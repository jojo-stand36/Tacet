import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import {
  CHECKOUT_RESIDUE,
  type MountCheck,
  removeSandboxPlaceholders,
} from '@tacet/adapter-claude-sdk/launch';
import {
  type AgentEvent,
  type AgentTerminal,
  BUILTIN_PRICES,
  type BudgetExceeded,
  type BudgetScope,
  type BudgetUnpriced,
  budgetKey,
  type CostLedger,
  capOf,
  costLedgerProjection,
  Decision,
  type DecisionScope,
  Escalation,
  type EventEnvelope,
  evaluatePolicies,
  HandoffPacket,
  type MaintenanceOp,
  type MaintenanceProblem,
  newUlid,
  type PricingTable,
  type Priority,
  type ProfileField,
  priceOn,
  pricingTable,
  redactSecrets,
  rootTaskId,
  type SessionHandle,
  type Spend,
  type SummaryPacket,
  type TacetConfig,
  type Task,
  type TaskInput,
  TaskPlan,
  type TaskState,
  TaskTarget,
  type TaskView,
  type TierConfig,
  tasksProjection,
  type Verification,
  type VerificationStatus,
} from '@tacet/core';
import {
  type EventStore,
  endMarkedProcesses,
  isWorkerMarker,
  newWorkerMarker,
  type OrphanProbe,
  type OrphanScope,
  type ProcessLockText,
  processLockHolder,
  releaseProcessLock,
  takeProcessLock,
  WORKER_MARKER_VAR,
} from '@tacet/core/node';
import { liveReplay, tableLedgerProjection } from '../gate/live.js';
import { TOOL_NAMES } from '../mcp/tools.js';
import { reviewFeedback } from '../review/adapter-reviewer.js';
import { reviewConfigProblem } from '../review/config.js';
import {
  type Integrator,
  MergeConflictError,
  PlanFailed,
  type Planner,
  type Reviewer,
  type ReviewResult,
  type Verifier,
  type VerifyResult,
  type WorkerAdapter,
  type WorkerMcp,
  type Workspace,
  type Workspaces,
  WorktreeRefusedError,
  workerRefusal,
} from './ports.js';
import { afterRefusal, type ChosenProfile, chooseProfile, type ProfileInput } from './profile.js';
import {
  HANDOFF_NOTE,
  inlineHandoffNote,
  RESUME_PROMPT,
  safePrompt,
  WORKER_SYSTEM_PROMPT,
  WORKER_SYSTEM_PROMPT_NO_TOOLS,
  workerPrompt,
} from './prompts.js';
import { blockedByFailure, pickReady, type SchedulableSubtask } from './scheduler.js';
import { decideToolRequest } from './tool-policy.js';
import { addCache } from './turns.js';

export interface MiniConductorOptions {
  store: EventStore;
  /** Effective config (`loadConfig`): tiers, workers, verify. */
  config: TacetConfig;
  /** Worker adapters by id (`tiers.*.adapter`), each on the `api_key` route. */
  adapters: Record<string, WorkerAdapter>;
  workspaces: Workspaces;
  planner: Planner;
  /** Default: passes, with the configured `verify` commands recorded as not run (#19). */
  verifier?: Verifier;
  /**
   * What the other repos registered with the Conductor spent in `month` (`YYYY-MM`, UTC), for the
   * machine-wide month cap (#35, owner decision (a)). Absent when this repo is not registered:
   * the month cap then counts this repo alone.
   */
  monthSpendElsewhere?: (month: string) => number;
  /**
   * The tiers that spend for a task beside its Workers, for the unpriced-model question (#35,
   * owner decision (c)): the planner's (asked before a root task is planned) and the escalation
   * gate's own reasoning (asked before a sub-task runs, as its Worker's questions use it). Absent
   * when no such session runs. The reviewer's tier is `tiers.review`, when a reviewer is given.
   */
  plannerTier?: TierConfig;
  reasonerTier?: TierConfig;
  /**
   * Reviews each sub-task's integrated change after its commands pass, when `review.enabled`
   * (#19): an `AdapterReviewer` on `tiers.review`. Required when review is on.
   */
  reviewer?: Reviewer;
  /** Brings Worker commits into the repo after each finished turn (#119). Default: none. */
  integrator?: Integrator;
  mcp: WorkerMcp;
  /** Single-instance lock, e.g. `<repoStateDir>/mini.lock`. */
  lockPath: string;
  /**
   * Where the process markers of running Worker sessions are kept (0600), so a restarted
   * Mini-conductor can end what a crashed one left running (#127). Default `<lockPath>.workers`.
   */
  processFile?: string;
  /** @internal Tests only: how the start-up sweep looks for unmarked orphans (#367). */
  orphanProbe?: OrphanProbe;
  /** Repo id stamped on events. */
  repo?: string;
  miniId?: string;
  /**
   * Directories replaced in the text of `maintenance.problem` events (#254), most specific first:
   * e.g. the worktree root by `<worktrees>`, the repo by `<repo>`, the home directory by `~`.
   */
  redactPaths?: ReadonlyArray<readonly [string, string]>;
  now?: () => Date;
  /** How often to look for answered escalations, in ms. Default 1000. */
  pollMs?: number;
  /**
   * How often to look for finished tasks whose result landed in its target, and free their
   * Worker checkouts when `worktrees.remove_merged` is on (#210), in ms. Default 10 minutes; it
   * also runs once at start.
   */
  landedSweepMs?: number;
}

/** What the pool knows about each Worker session, rebuilt from `worker.*` events. */
interface SessionRecord {
  sessionId: string;
  taskId: string;
  adapter?: string;
  workspaceId?: string;
  vendorSessionId?: string;
  ended?: string;
  /** Its checkout failed the integrity checks: never reuse it. */
  refused?: boolean;
  /** The commit its checkout started at (#134). */
  baseCommit?: string;
  /** The local branch its checkout started from, when it did: its task's target (#210). */
  baseBranch?: string;
  /** Its newest `worker.*` event (ms since the epoch): when its checkout was last used (#238). */
  activeAt?: number;
}

interface EscalationRecord {
  id: string;
  taskId: string;
  sessionId?: string;
  /** The Mini-conductor's own escalations say what they are about here (#134). */
  contextRef?: string | undefined;
  resolved: boolean;
  answer?: string;
  decisionId?: string;
  delivered: boolean;
}

/** One consistent reading of the log, rebuilt only when the log has grown. */
interface View {
  count: number;
  tasks: Record<string, TaskView>;
  sessions: Map<string, SessionRecord>;
  kinds: Map<string, string>;
  /** Sub-tasks the planner marked indivisible (#110). */
  indivisible: Set<string>;
  escalations: Map<string, EscalationRecord>;
  decisions: Map<string, string>;
  progress: Map<string, string>;
  /** When each Worker session last reported progress (ms), for the heartbeat. */
  progressAt: Map<string, number>;
  /**
   * Per sub-task, the latest handoff not yet taken up by a successor (#129): requested by
   * `sessionId`, with no `handoff.accepted` after it.
   */
  /** `packet` is the HandoffPacket as requested, when it parses (inlined for #184). */
  pendingHandoffs: Map<string, { handoffId: string; sessionId: string; packet?: HandoffPacket }>;
  /** Handoffs requested per sub-task, for `workers.max_handoffs`. */
  handoffCount: Map<string, number>;
  /** Spend per root task, day and month, and the caps raised (#35). */
  ledger: CostLedger;
  /** The last `seq` folded into `ledger`, so a rebuild folds only what came after (#35). */
  ledgerSeq: number;
}

/** What a Mini-conductor session of its own used (`aside`). */
export interface AsideUsage {
  inputTokens: number;
  outputTokens: number;
  /** Of `inputTokens`, read from and written to the prompt cache (#355). */
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  /** Of `cacheWriteTokens`, written with a 1-hour lifetime (#371). */
  cacheWrite1hTokens?: number;
  costUsd?: number;
  model?: string;
}

interface Run {
  sessionId: string;
  /** The commit its checkout started at (#134). */
  baseCommit?: string;
  subtaskId: string;
  adapterId: string;
  handle: SessionHandle;
  workspace: Workspace;
  revoke: () => void;
  /** Name of the Mini-conductor's MCP server in this Worker's config; '' without one. */
  mcpServerName: string;
  /** The Worker has the Mini-conductor's MCP tools (`capabilities().mcp`, #184). */
  mcp: boolean;
  /** Tool requests refused in the current turn ("tool: reason"), for a blocked turn (#184). */
  refused: string[];
  /**
   * Policy `ask` rules (by index) already escalated in this session, with the escalation: once
   * each (ADR-004 D).
   */
  askedRules: Map<number, string>;
  /** `commit` when the current turn started, so a turn's own commit can be told apart (#184). */
  turnBase?: string | undefined;
  /** Blocked turns in a row in this session, each escalated for it (#184); capped. */
  blockedInRow: number;
  text: string;
  /** The last complete assistant message, for the summary. */
  lastMessage?: string;
  /** The Worker's commit, once integrated into the repo. */
  commit?: string;
  /** A turn is running: answers wait until it ends. */
  turnActive: boolean;
  /** Last sign of life from the Worker (ms): any event, or a progress report. */
  lastActivity: number;
  /** When it was nudged, if it has been silent since. */
  nudgedAt?: number | undefined;
  /** Tool calls that started and have not finished: a long test run is not a stuck Worker. */
  openTools: Map<string, number>;
  /** The latest progress report already counted (its timestamp). */
  progressSeen?: number | undefined;
  /** The turn's end is being handled, so it is handled once. */
  settling: boolean;
  /** Aborts a verification in progress when the session ends (#19). */
  verifyAbort?: AbortController | undefined;
  /** Aborted when the session stops running here: its terminal's viewers stop with it (#201). */
  gone: AbortController;
}

/**
 * Whether `verify` commands run for Codex Workers (#19). Off until the owner decides: the
 * commands run code the Worker wrote outside the Codex sandbox, which keeps the shared `.git`
 * read-only for the Worker itself (ARCHITECTURE.md §6). Off, their sub-tasks are recorded as
 * not verified, with this reason.
 */
export const VERIFY_CODEX_WORKERS = false;
const CODEX_ADAPTERS: ReadonlySet<string> = new Set(['codex-app-server', 'acp:codex-acp']);
const CODEX_NOT_VERIFIED = 'codex verify pending sandbox decision';
/** The command name `worker.verification` records for a failure before any command ran. */
const CHECKOUT_CHECK = '(verification failed before any command)';

/**
 * A check's result with the reviewer's verdict folded in (#19). Blocking findings fail it, with
 * the findings as the Worker's feedback. A reviewer that gave no verdict turns `passed` into
 * `partial` (owner decision pending: block instead) and leaves `not_run` or `partial` as they
 * are; an approval turns commands `not_run` into `partial`.
 */
function withReview(v: VerifyResult, r: ReviewResult): VerifyResult {
  const blocking = r.findings.filter((f) => f.severity !== 'minor').length;
  const review = {
    status: r.status,
    adapter: r.adapter,
    ...(r.model !== undefined ? { model: r.model } : {}),
    blocking,
  };
  const notes = (extra: string) => (v.notes ? `${v.notes}\n${extra}` : extra);
  if (r.status === 'failed') {
    // Counts only: the findings' text goes to the Worker as its feedback, never into events or
    // up to the Conductor (coordinator requirement on #19).
    return {
      ...v,
      status: 'failed',
      notes: notes(
        `Review requested changes: ${blocking} blocking finding(s), ${r.findings.length - blocking} minor.`,
      ),
      feedback: reviewFeedback(r.findings),
      review,
    };
  }
  if (r.status === 'error') {
    return {
      ...v,
      status: v.status === 'passed' ? 'partial' : v.status,
      notes: notes(`Review did not finish: ${r.notes ?? 'no verdict'}.`),
      review,
    };
  }
  return { ...v, status: v.status === 'not_run' ? 'partial' : v.status, review };
}

const TERMINAL: ReadonlySet<TaskState> = new Set(['completed', 'failed', 'canceled', 'rejected']);

/** Adapters whose Workers run in Claude Code's Linux sandbox, which leaves placeholders (#263). */
const CLAUDE_SANDBOXED: ReadonlySet<string> = new Set(['claude-sdk', 'pty:claude']);
/** Adapters whose Workers cannot run git, so Tacet commits their work (#260). */
const CANNOT_COMMIT: ReadonlySet<string> = new Set([
  'claude-sdk',
  'pty:claude',
  'acp:claude-acp',
  'acp:gemini',
]);

/**
 * An empty file at one of the paths Claude Code's Linux sandbox leaves placeholders (#263) or,
 * when it dies mid-command, mount points (#391) at, in a checkout that sandbox ran in.
 */
function isSandboxPlaceholder(run: Run, path: string): boolean {
  if (!CLAUDE_SANDBOXED.has(run.adapterId) || !CHECKOUT_RESIDUE.includes(path)) return false;
  try {
    const st = lstatSync(join(run.workspace.path, path));
    return st.isFile() && st.size === 0;
  } catch {
    return false;
  }
}

/** What a checkout has left uncommitted (#261), or why that is not known. */
type Uncommitted = { changes: { path: string; untracked: boolean }[] } | { unknown: string };

/** Why a sub-task that changed files but made no commit failed (#261). */
function notIntegrated(run: Run, left: readonly { path: string }[]): string {
  const why = CANNOT_COMMIT.has(run.adapterId)
    ? `${run.adapterId} Workers cannot run git, and Tacet did not commit for it, #260`
    : 'the Worker must commit its work';
  return `nothing was integrated: the Worker changed ${pathsNote(left)} but made no commit, so the change never left its checkout (${why})`;
}

/** The message of a commit Tacet makes for a Worker (#260): the goal's first line, and who. */
function commitMessage(task: Task, run: Run): string {
  const line = (task.goal.split('\n')[0] ?? '').replace(CONTROL, ' ').trim() || 'Worker changes';
  // By code points, so a surrogate pair is never split.
  const chars = [...line];
  const subject = chars.length > 72 ? `${chars.slice(0, 69).join('')}...` : line;
  return `${subject}\n\nCommitted by Tacet for a Worker that cannot run git (#260).\n\nTacet-Task: ${run.subtaskId}\nTacet-Session: ${run.sessionId}\n`;
}

/** Control and bidi characters, kept out of messages that quote Worker-chosen text. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching them is the point.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** At most this many paths are looked for; reaching it means there may be more. */
const MAX_UNCOMMITTED = 1000;

/**
 * A few of `left`'s paths, and how many there are. The paths are the Worker's choice: each is
 * quoted (no control characters get through), redacted and cut short.
 */
function pathsNote(left: readonly { path: string }[]): string {
  const shown = left.slice(0, 5).map((c) => {
    const p = redactSecrets(c.path);
    return JSON.stringify(p.length > 120 ? `${p.slice(0, 117)}...` : p);
  });
  const count = left.length >= MAX_UNCOMMITTED ? `${left.length} or more` : `${left.length}`;
  const more = left.length > shown.length ? `, and ${left.length - shown.length} more` : '';
  return `${count} file${left.length === 1 ? '' : 's'} (${shown.join(', ')}${more})`;
}

/** The status message of a completed sub-task, when there is anything to say (#261). */
function completedNote(
  v: VerifyResult,
  committed: boolean,
  left: Uncommitted,
): { message?: string } {
  const parts = [
    ...(v.status !== 'passed' ? [verifyNote(v.status, v.notes)] : []),
    ...(!committed && !('unknown' in left) ? ['no change: the Worker made no commit'] : []),
    ...(!committed && 'unknown' in left
      ? [`the Worker made no commit, and its checkout could not be checked (${left.unknown})`]
      : []),
    ...(committed && 'unknown' in left
      ? [`could not check for changes left uncommitted (${left.unknown})`]
      : []),
    ...(committed && 'changes' in left && left.changes.length > 0
      ? [`${pathsNote(left.changes)} left uncommitted, not in the result`]
      : []),
  ];
  return parts.length > 0 ? { message: parts.join('; ') } : {};
}

/** What a completed sub-task's verification status means, in words, when it is not `passed`. */
function verifyNote(status: VerificationStatus, notes?: string): string {
  const what =
    status === 'not_run'
      ? 'verification did not run'
      : status === 'partial'
        ? 'verification ran only in part'
        : `verification ${status}`;
  return notes ? `${what} (${notes.slice(0, 300)})` : what;
}
/** Sub-task states the parent mirrors while no sub-task failed for good (ADR-003 §4). */
const WAITING: ReadonlySet<TaskState> = new Set(['input_required', 'auth_required']);
const COUNTED: ReadonlySet<string> = new Set(['failed', 'stuck']);
/** Blocked turns in a row after which a Worker without Tacet's tools is stopped (#184, #324). */
const MAX_BLOCKED_IN_ROW = 2;
/** Session states after which a Worker's terminal shows nothing new (#201). */
const ENDED_STATES: ReadonlySet<string> = new Set(['done', 'error', 'cancelled']);
/** Handoffs one sub-task may request when `workers.max_handoffs` is not set (#129). */
const DEFAULT_MAX_HANDOFFS = 3;

/**
 * The Mini-conductor's core loop (#17): accept a task, plan it into sub-tasks, schedule them
 * onto Workers by dependency and capacity, verify each finished turn, and roll results up as
 * summary packets. All state lives in the event log; `start()` rebuilds it, so a restart
 * mid-task resumes without losing work.
 */
export class MiniConductor {
  readonly #o: MiniConductorOptions;
  readonly #runs = new Map<string, Run>();
  readonly #planning = new Set<string>();
  /** Aborts the planner of a task, for `cancel()`. */
  readonly #planAborts = new Map<string, AbortController>();
  /** Background work (plans, Worker event loops) that `stop()` waits for. */
  readonly #inflight = new Set<Promise<unknown>>();
  /** Process markers of Worker sessions that may be running, by session (#127). */
  readonly #markers = new Map<string, string>();
  /**
   * Where each marker's session or `verify` command runs and since when, by marker: written next
   * to the markers (`<processFile>.scopes`), so after a crash the next start can also end, on
   * macOS, what it left running that shows no marker (#367).
   */
  readonly #scopes = new Map<string, OrphanScope>();
  /** Git errors combining a sub-task's dependencies, by sub-task (#134). */
  readonly #combineFailures = new Map<string, number>();
  #timer: NodeJS.Timeout | undefined;
  #sweepTimer: NodeJS.Timeout | undefined;
  /** The generation whose landed sweep is in flight, so a slow one is never started twice. */
  #sweepingGen: number | undefined;
  /** Checkouts whose session is ending: closed and discarded, but maybe not yet gone (#210). */
  readonly #closing = new Set<string>();
  /** Maintenance problems recorded by this process (#254), by op, task, workspace and text. */
  readonly #problems = new Set<string>();
  /** Finished tasks whose pin ref this process has deleted, or found none for (#247). */
  readonly #unpinned = new Set<string>();
  #abort = new AbortController();
  /** Bumped by start and stop; work started under an older generation drops its result. */
  #gen = 0;
  #started = false;
  #ticking: Promise<void> = Promise.resolve();
  #view: View | undefined;
  /** The built-in prices with the user's `pricing:` over them (#35, user layer only). */
  #pricing: PricingTable = BUILTIN_PRICES;
  /** Root tasks whose planner a spent cap stopped: not a failed planning (#35). */
  readonly #budgetAborted = new Set<string>();
  readonly #errors: unknown[] = [];

  constructor(opts: MiniConductorOptions) {
    for (const [id, w] of Object.entries(opts.adapters)) {
      // The label must match what the adapter itself reports, where it reports one.
      const own = (w.adapter as { authRoute?: unknown }).authRoute;
      if (w.authRoute !== 'api_key' || (own !== undefined && own !== 'api_key')) {
        throw new Error(
          `adapter ${id}: Workers run unattended and must use the api_key route (#65)`,
        );
      }
      const refused = workerRefusal(w);
      if (refused) throw new Error(`adapter ${id}: refused for Workers: ${refused}`);
    }
    const worker = opts.config.tiers?.worker;
    if (!worker) throw new Error('config has no tiers.worker');
    for (const tier of [worker, opts.config.tiers?.review]) {
      if (tier && !opts.adapters[tier.adapter]) {
        throw new Error(`no Worker adapter ${tier.adapter} for its tier`);
      }
    }
    // A Worker with neither Tacet's MCP tools nor approval requests could never reach the
    // Mini-conductor (#184): refused here, once, not on every attempt.
    const caps = opts.adapters[worker.adapter]?.adapter.capabilities();
    if (caps && !caps.mcp && caps.approvals !== 'roundtrip') {
      throw new Error(
        `${worker.adapter} has neither Tacet's MCP tools nor approval requests: it cannot run a Worker (#184)`,
      );
    }
    const problem = reviewConfigProblem(opts.config);
    if (problem) throw new Error(problem);
    if (opts.config.review?.enabled && !opts.reviewer) {
      throw new Error('review.enabled: review is on but no reviewer was given');
    }
    this.#o = opts;
    this.#pricing = pricingTable(opts.config.pricing);
  }

  /** Errors from background work (planning, Worker runs), for logs and tests. */
  get errors(): readonly unknown[] {
    return this.#errors;
  }

  /** Start: take the single-instance lock, rebuild state from the log, and resume. */
  async start(): Promise<void> {
    if (this.#started) return;
    this.#lock();
    try {
      // Before anything resumes: a Worker a crashed predecessor left running would race it.
      await this.#endStaleWorkers();
    } catch (err) {
      this.#unlock();
      throw err;
    }
    // Under the lock, before a checkout is looked up: the registry catches up with the disk.
    await this.#o.workspaces.reconcile?.().catch((err: unknown) => this.#problem('reconcile', err));
    // Before any session resumes in them: what crashed Claude sessions left in their checkouts.
    await this.#removeCrashPlaceholders();
    this.#started = true;
    this.#gen += 1;
    this.#abort = new AbortController();
    const v = this.#state();
    // Sessions without `worker.ended` belonged to a Mini-conductor that stopped without closing
    // them (a crash): they are gone now. Recording that is what lets their sub-tasks resume.
    const ended: EventEnvelope[] = [];
    for (const s of v.sessions.values()) {
      if (s.ended === undefined) {
        // One that had handed off is never resumed: its successor starts from the packet (#129).
        const handedOff = v.pendingHandoffs.get(s.taskId)?.sessionId === s.sessionId;
        ended.push(
          this.#env(
            s.taskId,
            'worker.ended',
            { sessionId: s.sessionId, reason: handedOff ? 'handoff' : 'restart' },
            s.sessionId,
          ),
        );
      }
    }
    // A login problem may be fixed by now: try those sub-tasks again.
    for (const t of Object.values(v.tasks)) {
      if (t.task.parentId && t.state === 'auth_required') {
        ended.push(
          this.#env(t.task.id, 'task.status', {
            state: 'working',
            message: 'retrying after a restart',
          }),
        );
      }
    }
    if (ended.length > 0) this.#o.store.append(ended);
    for (const t of Object.values(v.tasks)) {
      if (!t.task.parentId && !TERMINAL.has(t.state) && t.plan === undefined) this.#plan(t.task);
    }
    this.#timer = setInterval(() => this.#kick(), this.#o.pollMs ?? 1000);
    this.#timer.unref();
    this.#kick();
    this.#sweepTimer = setInterval(() => this.#sweep(), this.#o.landedSweepMs ?? 10 * 60_000);
    this.#sweepTimer.unref();
    this.#sweep();
  }

  /** Accept a task. Returns its id; planning and scheduling continue in the background. */
  submit(input: Omit<TaskInput, 'id' | 'createdAt' | 'parentId'> & { id?: string }): string {
    if (!this.#started) throw new Error('call start() first');
    if ('parentId' in input) throw new Error('sub-tasks are created by the Mini-conductor');
    const id = input.id ?? newUlid(this.#now().getTime());
    // `/` separates a task from its sub-tasks, so ids never collide.
    if (id.includes('/')) throw new Error('task ids must not contain "/"');
    if (this.#state().tasks[id]) throw new Error(`task ${id} already exists`);
    const task = { ...input, id, createdAt: this.#now().toISOString() };
    this.#o.store.append(this.#env(id, 'task.created', task));
    const view = this.#state().tasks[id];
    if (view) this.#plan(view.task);
    return id;
  }

  /**
   * The live terminal of Worker session `sessionId` as bytes, for the control port's `/pty` path
   * (#201, ADR-003 §5); undefined when that session is not running here or its adapter has no
   * terminal. It starts with the scrollback, so a viewer can draw the screen, then follows the
   * output. A viewer that fell behind (its terminal stream ended while the session runs on) gets a
   * reset (`ESC c`) and the scrollback again. It ends when the session stops running here, as this
   * Mini-conductor decides, whatever the terminal does, or when `signal` aborts (the viewer left):
   * either way the terminal stream is let go at once, even while it waits for output. Never logged:
   * it is the Worker's own terminal and may show what the Worker printed.
   */
  terminalStream(sessionId: string, signal?: AbortSignal): AsyncIterable<Uint8Array> | undefined {
    const run = [...this.#runs.values()].find((r) => r.sessionId === sessionId);
    const adapter = run && this.#o.adapters[run.adapterId]?.adapter;
    let term: AgentTerminal | undefined;
    try {
      term = run && adapter?.terminal?.(run.handle);
    } catch {
      // Closed meanwhile: no terminal to show.
    }
    if (!run || !adapter || !term || run.gone.signal.aborted) return undefined;
    const stop = AbortSignal.any([
      run.gone.signal,
      this.#abort.signal,
      ...(signal ? [signal] : []),
    ]);
    const live = () =>
      !stop.aborted &&
      this.#started &&
      this.#runs.get(run.subtaskId) === run &&
      !ENDED_STATES.has(adapter.status(run.handle));
    const encoder = new TextEncoder();
    return (async function* () {
      let reset = '';
      while (live()) {
        const output = term.output()[Symbol.asyncIterator]();
        // Stopped while waiting for output: ending the terminal stream wakes that wait.
        const letGo = () => void output.return?.();
        stop.addEventListener('abort', letGo, { once: true });
        let chunks = 0;
        try {
          const screen = reset + term.scrollback();
          if (screen) yield encoder.encode(screen);
          for (;;) {
            const next = await output.next();
            if (next.done || stop.aborted) break;
            chunks++;
            yield encoder.encode(next.value);
          }
        } finally {
          stop.removeEventListener('abort', letGo);
          await output.return?.();
        }
        // Still running: this viewer fell behind and was dropped (possibly before it read
        // anything). Wait a moment before drawing again, so a terminal that ended before its
        // session is seen to end is not polled hot.
        if (chunks === 0 && live()) await new Promise((r) => setTimeout(r, 100));
        reset = '\x1bc';
      }
    })();
  }

  /**
   * Whether a hard cap `taskId` spends from is spent (#356): its root task's, today's or this
   * month's, by the same check that stops Workers. False when not running.
   */
  budgetSpent(taskId: string): boolean {
    return this.#started && this.#overBudget(taskId) !== undefined;
  }

  /**
   * Run a session of the Mini-conductor's own for `taskId` (the escalation gate's reasoning,
   * #25): its process marker recorded first, so a crash leaves nothing running unaccounted for;
   * whatever it left running ended afterwards; aborted when the Mini-conductor stops, and waited
   * for by `stop()`; and what it used, as `fn` reports it through `charge` (even when `fn`
   * throws), charged to the task (`agent.usage`). Throws when not running.
   */
  aside<T>(
    taskId: string,
    label: string,
    fn: (ctx: {
      marker: string;
      signal: AbortSignal;
      charge: (usage: AsideUsage) => void;
    }) => Promise<T>,
  ): Promise<T> {
    if (!this.#started) return Promise.reject(new Error('the Mini-conductor is not running'));
    // A spent cap holds the Mini-conductor's own sessions too (#356).
    if (this.budgetSpent(taskId)) {
      return Promise.reject(new Error(`a budget ${taskId} spends from is spent`));
    }
    const marker = newWorkerMarker();
    const key = `${label}:${newUlid(this.#now().getTime())}`;
    this.#markers.set(key, marker);
    this.#saveMarkers();
    const used: AsideUsage = { inputTokens: 0, outputTokens: 0 };
    const charge = (u: AsideUsage) => {
      used.inputTokens += u.inputTokens;
      used.outputTokens += u.outputTokens;
      addCache(used, u);
      if (u.costUsd !== undefined) used.costUsd = (used.costUsd ?? 0) + u.costUsd;
      if (u.model !== undefined) used.model = u.model;
    };
    const run = (async () => {
      try {
        return await fn({ marker, signal: this.#abort.signal, charge });
      } finally {
        await endMarkedProcesses([marker]).catch(() => undefined);
        if (this.#markers.get(key) === marker) {
          this.#markers.delete(key);
          this.#saveMarkers();
        }
        if (used.inputTokens > 0 || used.outputTokens > 0 || (used.costUsd ?? 0) > 0) {
          const costUsd =
            used.costUsd !== undefined ? Math.round(used.costUsd * 1e6) / 1e6 : undefined;
          this.#o.store.append(
            this.#env(taskId, 'agent.usage', {
              t: 'usage',
              source: 'reported',
              ...used,
              ...(costUsd !== undefined ? { costUsd } : {}),
            }),
          );
        }
      }
    })();
    // `stop()` waits for it before it lets go of the lock and the store. Its failure is the
    // caller's to handle (the gate records it), not the Mini-conductor's.
    this.#track(run.catch(() => undefined));
    return run;
  }

  /**
   * Why the Worker session `sessionId` may not hand off now, or undefined if it may (#129). Asked
   * by the MCP backend before it records a `request_handoff`, so a refused one leaves no packet:
   * a session that is not running here, one whose turn is being verified or integrated, a task
   * that has ended, or a sub-task past `workers.max_handoffs`.
   */
  handoffRefusal(sessionId: string): string | undefined {
    const run = [...this.#runs.values()].find((r) => r.sessionId === sessionId);
    if (!this.#started || !run) return 'this session is not running';
    if (this.#ended(run.subtaskId)) return 'the task has ended';
    if (run.settling) return 'your turn is being checked; wait for its result, then hand off';
    const max = this.#o.config.workers?.max_handoffs ?? DEFAULT_MAX_HANDOFFS;
    if ((this.#state().handoffCount.get(run.subtaskId) ?? 0) >= max) {
      return `handoff limit reached (${max} for this sub-task): finish the sub-task or escalate`;
    }
    return undefined;
  }

  /**
   * The Worker session `sessionId` handed off (#129, ARCHITECTURE.md §2.3): it is ended
   * (`worker.ended`, `handoff`) at once, so its turn ending counts for nothing, and a successor
   * starts in the same checkout, seeded from the packet (`read_task` returns it). The session
   * that handed off is never resumed. Called by the MCP backend after it recorded the packet.
   */
  handoff(sessionId: string): void {
    const run = [...this.#runs.values()].find((r) => r.sessionId === sessionId);
    if (!run) return;
    // `#end` takes the run off before its first await, so nothing of its turn is used.
    this.#track(this.#end(run, 'handoff', 'handed off to a new session').then(() => this.#kick()));
  }

  /**
   * Answer an open escalation as the user (standalone `tacet run`, #21, until the inbox of #26).
   * The answer is recorded as a Decision with source `user` (ARCHITECTURE §2.2: reusable
   * precedent), scope `task` unless the user chose `repo`, then as `escalation.resolved` naming
   * it, and is delivered to the Worker as its next turn. For an approval request (a repo-wide
   * decision a Worker proposed, category `decision`), an answer of "approve" (or "yes") records
   * the proposal itself, under the id the Worker was given, as the user's; anything else records
   * the answer and leaves the proposal unrecorded. Throws for an unknown escalation or one
   * already resolved.
   */
  answer(
    escalationId: string,
    answer: string,
    opts: { scope?: DecisionScope; rationale?: string } = {},
  ): void {
    if (!this.#started) throw new Error('call start() first');
    const x = this.#state().escalations.get(escalationId);
    if (!x) throw new Error(`unknown escalation ${escalationId}`);
    if (x.resolved) {
      const withdrawn = x.answer === WITHDRAWN_ANSWER;
      throw new Error(
        withdrawn
          ? `escalation ${escalationId} was withdrawn: its task was canceled`
          : `escalation ${escalationId} is already resolved`,
      );
    }
    if (answer.trim() === '') throw new Error('an answer must not be empty');
    const raised = this.#raised(x.taskId, escalationId);
    const at = this.#now();
    const proposal = raised?.category === 'decision' ? raised.proposedDecision : undefined;
    const approved = proposal !== undefined && isApproval(answer);
    const decision = Decision.parse(
      approved
        ? {
            id: proposal.decisionId,
            escalationId,
            taskId: x.taskId,
            ...(this.#o.repo !== undefined ? { repo: this.#o.repo } : {}),
            topic: proposal.topic,
            decision: proposal.decision,
            // The user's own words only: the proposal's rationale is the Worker's, and a user
            // decision is precedent other Workers read (#25 review).
            ...(opts.rationale !== undefined ? { rationale: opts.rationale } : {}),
            scope: 'repo',
            source: 'user',
            tags: [],
            decidedAt: at.toISOString(),
          }
        : {
            id: newUlid(at.getTime()),
            escalationId,
            taskId: x.taskId,
            ...(this.#o.repo !== undefined ? { repo: this.#o.repo } : {}),
            topic: raised?.question ?? escalationId,
            decision: answer,
            ...(opts.rationale !== undefined ? { rationale: opts.rationale } : {}),
            // An approval request is answered for this task only, whatever the reply says.
            scope: proposal !== undefined ? 'task' : (opts.scope ?? 'task'),
            source: 'user',
            tags: [],
            decidedAt: at.toISOString(),
          },
    );
    // One append: the decision never exists without the answer that made it, nor the reverse.
    this.#o.store.append([
      this.#env(x.taskId, 'decision.recorded', decision, x.sessionId),
      this.#env(
        x.taskId,
        'escalation.resolved',
        { escalationId, answer, source: 'user', decisionId: decision.id },
        x.sessionId,
      ),
    ]);
    this.#kick();
  }

  /** The escalation as it was raised, read from the log. */
  #raised(taskId: string, escalationId: string): Escalation | undefined {
    for (const e of this.#o.store.query({ taskId, typePrefix: 'escalation.raised' })) {
      const parsed = Escalation.safeParse(e.envelope.data);
      if (parsed.success && parsed.data.id === escalationId) return parsed.data;
    }
    return undefined;
  }

  /**
   * Cancel a task (#202): it and its unfinished sub-tasks are recorded as `canceled`, their open
   * Worker sessions are ended (`worker.ended` with reason `canceled`, which is never resumed), its
   * planner is stopped, and nothing more starts for it. Work already under way for it (a Worker
   * starting, an integration, a roll-up) records nothing more once it returns. Returns the ids
   * canceled. Throws for an unknown task, a sub-task, or a task that has already ended. A planner
   * that ignores its abort signal keeps `settled()` waiting until it returns; its plan is dropped.
   */
  async cancel(taskId: string): Promise<string[]> {
    if (!this.#started) throw new Error('call start() first');
    const v = this.#state();
    const problem = cancelProblem(v, taskId);
    if (problem) throw new Error(problem);
    this.#planAborts.get(taskId)?.abort();
    const runs = [...this.#runs.values()].filter(
      (r) => r.subtaskId === taskId || r.subtaskId.startsWith(`${taskId}/`),
    );
    // Recorded first, so the scheduler starts nothing more for it while the sessions close.
    const { events, canceled } = cancelEvents(v, taskId, (...a) => this.#env(...a), {
      open: new Set(runs.map((r) => r.sessionId)),
    });
    this.#o.store.append(events);
    await Promise.all(runs.map((r) => this.#end(r, 'canceled', CANCELED_MESSAGE)));
    this.#kick();
    return canceled;
  }

  /**
   * Wait until there is nothing left to do now: nothing planning or running, nothing ready to
   * start, no answer waiting to be delivered and no result waiting to be rolled up.
   */
  async settled(timeoutMs = 60_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      await this.#ticking;
      const busy = [...this.#runs.values()].some((r) => r.settling || r.turnActive);
      // Idle sessions waiting on a person's answer do not count: there is nothing to do now.
      if (!busy && this.#planning.size === 0 && !this.#hasWork()) return;
      if (Date.now() > deadline) {
        throw new Error('timed out waiting for the Mini-conductor to settle');
      }
      await new Promise((r) => setTimeout(r, 20));
      this.#kick();
    }
  }

  /**
   * Stop: close every Worker session, recorded as `restart` so the next `start()` resumes it,
   * wait for background work, and release the lock.
   */
  async stop(): Promise<void> {
    if (!this.#started) return;
    this.#started = false;
    this.#gen += 1;
    this.#abort.abort();
    if (this.#timer) clearInterval(this.#timer);
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    await this.#ticking;
    await Promise.all([...this.#runs.values()].map((r) => this.#end(r, 'restart')));
    await Promise.allSettled([...this.#inflight]);
    this.#unlock();
  }

  /**
   * @internal Tests only: abandon everything without recording it, as a crash would. Sessions
   * are left to the adapter; nothing more is written to the log by this instance.
   */
  crashForTest(): void {
    this.#started = false;
    this.#gen += 1;
    this.#abort.abort();
    if (this.#timer) clearInterval(this.#timer);
    if (this.#sweepTimer) clearInterval(this.#sweepTimer);
    this.#runs.clear();
    this.#unlock();
  }

  #live(gen: number): boolean {
    return this.#started && gen === this.#gen;
  }

  /**
   * Whether a sub-task, or the task it belongs to, has ended (canceled, say, #202): work still
   * under way for it (a Worker starting, an integration, a roll-up) must not record anything more.
   */
  #ended(taskId: string): boolean {
    const { tasks } = this.#state();
    const root = taskId.split('/')[0] as string;
    return [taskId, root].some((id) => {
      const state = tasks[id]?.state;
      return state !== undefined && TERMINAL.has(state);
    });
  }

  #track<T>(p: Promise<T>): void {
    const tracked = p
      .catch((err: unknown) => this.#errors.push(err))
      .finally(() => {
        this.#inflight.delete(tracked);
      });
    this.#inflight.add(tracked);
  }

  // ---- planning --------------------------------------------------------------------------

  #plan(task: Task): void {
    if (this.#planning.has(task.id)) return;
    // A spent cap holds the planner too: the task is planned once the cap is raised (#35). So does
    // a question about the planner's model, whose cost cannot be known.
    if (this.#overBudget(task.id) || this.#unpricedPending(task.id)) return;
    const refused = this.#unpricedRefused(task.id);
    if (refused) {
      this.#o.store.append(
        this.#env(task.id, 'task.status', {
          state: 'failed',
          message: `not planned: the cost of ${refused} is not known, and you chose not to run it (#35)`,
        }),
      );
      return;
    }
    this.#planning.add(task.id);
    const gen = this.#gen;
    const abort = new AbortController();
    this.#planAborts.set(task.id, abort);
    // A task canceled while it was being planned keeps its state: the plan is dropped.
    const dropped = () => {
      const state = this.#state().tasks[task.id]?.state;
      return (
        !this.#live(gen) ||
        (state !== undefined && TERMINAL.has(state)) ||
        this.#budgetAborted.has(task.id)
      );
    };
    this.#track(
      (async () => {
        try {
          if (this.#o.workspaces.head && !this.#target(task.id)) {
            await this.#pinTarget(task.id, dropped);
            if (dropped()) return;
          }
          const base = this.#target(task.id)?.commit;
          const proposal = await this.#o.planner.plan(task, {
            signal: AbortSignal.any([this.#abort.signal, abort.signal]),
            ...(base !== undefined ? { base } : {}),
          });
          if (dropped()) return;
          const idOf = new Map(proposal.subtasks.map((s, i) => [s.key, `${task.id}/${i + 1}`]));
          const plan = TaskPlan.parse({
            subtasks: proposal.subtasks.map((s) => ({
              id: idOf.get(s.key),
              goal: s.goal,
              acceptanceCriteria: s.acceptanceCriteria,
              kind: s.kind ?? 'implement',
              dependsOn: (s.dependsOn ?? []).map((d) => idOf.get(d) ?? d),
              ...(s.indivisible ? { indivisible: true } : {}),
            })),
            ...(proposal.planner ? { planner: proposal.planner } : {}),
            ...(proposal.rationale !== undefined ? { rationale: proposal.rationale } : {}),
          });
          const now = this.#now().toISOString();
          // One batch: a crash leaves either no plan (re-planned on start) or the whole plan.
          this.#o.store.append([
            ...(proposal.usage
              ? [
                  this.#env(task.id, 'agent.usage', {
                    t: 'usage',
                    source: 'reported',
                    ...proposal.usage,
                  }),
                ]
              : []),
            this.#env(task.id, 'task.planned', plan),
            ...plan.subtasks.map((s) =>
              this.#env(s.id, 'task.created', {
                id: s.id,
                goal: s.goal,
                acceptanceCriteria: s.acceptanceCriteria,
                priority: task.priority,
                parentId: task.id,
                ...(task.contextId !== undefined ? { contextId: task.contextId } : {}),
                createdAt: now,
              }),
            ),
            this.#env(task.id, 'task.status', { state: 'working' }),
          ]);
        } catch (err) {
          // A failed or dropped plan's session spent all the same: charge it (#35).
          const u = err instanceof PlanFailed ? err.usage : undefined;
          const charge =
            u && (u.inputTokens || u.outputTokens || u.costUsd)
              ? [this.#env(task.id, 'agent.usage', { t: 'usage', source: 'reported', ...u })]
              : [];
          if (dropped()) {
            try {
              if (charge.length > 0) this.#o.store.append(charge);
            } catch (e) {
              if (this.#live(gen)) this.#errors.push(e);
            }
            return;
          }
          this.#errors.push(err);
          this.#o.store.append([
            ...charge,
            this.#env(task.id, 'task.status', {
              state: 'failed',
              message: redactSecrets(`planning failed: ${(err as Error).message}`),
            }),
          ]);
        } finally {
          this.#planning.delete(task.id);
          this.#budgetAborted.delete(task.id);
          if (this.#planAborts.get(task.id) === abort) this.#planAborts.delete(task.id);
          this.#kick();
        }
      })(),
    );
  }

  // ---- scheduling ------------------------------------------------------------------------

  #kick(): void {
    if (!this.#started) return;
    const gen = this.#gen;
    this.#ticking = this.#ticking
      .then(() => (this.#live(gen) ? this.#tick(gen) : undefined))
      .catch((err) => {
        this.#errors.push(err);
      });
  }

  async #tick(gen: number): Promise<void> {
    this.#withdrawOnCanceled();
    await this.#enforceBudgets();
    // Tasks a spent cap kept from being planned, once it is raised (#35).
    for (const t of Object.values(this.#state().tasks)) {
      if (!t.task.parentId && !TERMINAL.has(t.state) && t.plan === undefined) this.#plan(t.task);
    }
    for (const run of [...this.#runs.values()]) {
      if (!this.#live(gen)) return;
      await this.#deliverAnswers(run);
    }
    this.#checkHealth(gen);
    this.#failBlocked();
    await this.#rollUp(gen);
    for (const id of this.#ready()) {
      if (!this.#live(gen)) return;
      // One sub-task that cannot start must not hold up the others, nor be retried every tick.
      await this.#run(id, gen).catch((err: unknown) => {
        this.#errors.push(err);
        if (this.#ended(id)) return;
        this.#o.store.append(
          this.#env(id, 'task.status', {
            state: 'failed',
            message: redactSecrets(`could not start a Worker: ${(err as Error).message}`),
          }),
        );
      });
    }
  }

  /**
   * Worker health (#17, after Gas Town's Witness; ADR-001): one heartbeat per session, fed by
   * every adapter event and every `report_progress`. A Worker silent in the middle of a turn for
   * `stuck_after_s` is nudged; still silent `nudge_grace_s` later, its session is replaced (a
   * `stuck` attempt). A session between turns (waiting on an answer) is not judged; nor is one
   * inside a tool call, until the call has been open for `stuck_after_s + nudge_grace_s` (a hung
   * test watcher or editor prompt).
   *
   * The nudge is recorded, not sent: the Claude and Codex adapters queue input sent during a turn
   * as the next turn, so a hung Worker would never read it, and a slow one would start an extra
   * turn while its checkout is integrated and verified.
   */
  #checkHealth(gen: number): void {
    const w = this.#o.config.workers ?? {};
    const stuckMs = (w.stuck_after_s ?? 300) * 1000;
    const graceMs = (w.nudge_grace_s ?? 900) * 1000;
    const now = this.#now().getTime();
    const v = this.#state();
    for (const run of [...this.#runs.values()]) {
      if (!this.#live(gen)) return;
      if (!run.turnActive || run.settling || this.#runs.get(run.subtaskId) !== run) continue;
      const oldestTool = Math.min(...run.openTools.values());
      if (run.openTools.size > 0 && now - oldestTool < stuckMs + graceMs) continue;
      const progress = v.progressAt.get(run.sessionId);
      // A new report is a sign of life when the daemon sees it. Its timestamp comes from the MCP
      // backend's clock, so it only identifies the report and is never trusted as a time.
      if (progress !== undefined && progress !== run.progressSeen) {
        run.progressSeen = progress;
        run.lastActivity = Math.max(run.lastActivity, Math.min(progress, now));
        run.nudgedAt = undefined;
      }
      const silent = now - run.lastActivity;
      if (run.nudgedAt === undefined) {
        if (silent < stuckMs) continue;
        run.nudgedAt = now;
        this.#o.store.append(
          this.#env(
            run.subtaskId,
            'worker.nudged',
            { sessionId: run.sessionId, silentForMs: silent },
            run.sessionId,
          ),
        );
      } else if (now - run.nudgedAt >= graceMs) {
        this.#track(
          this.#end(run, 'stuck', `silent for ${Math.round(silent / 1000)} s after a nudge`).then(
            () => {
              if (this.#live(gen)) this.#afterFailure(run.subtaskId);
            },
          ),
        );
      }
    }
  }

  /** Is there something the next tick would do? */
  #hasWork(): boolean {
    const v = this.#state();
    if (this.#ready().length > 0 || blockedByFailure(this.#schedulable()).length > 0) return true;
    if (this.#parentUpdates(v).length > 0) return true;
    return [...this.#runs.values()].some((r) => this.#undelivered(r.subtaskId).length > 0);
  }

  /** Sub-tasks of open tasks, as the scheduler sees them. */
  #schedulable(): SchedulableSubtask[] {
    const { tasks, kinds } = this.#state();
    const out: SchedulableSubtask[] = [];
    let order = 0;
    for (const parent of Object.values(tasks)) {
      if (parent.task.parentId || !parent.plan || TERMINAL.has(parent.state)) continue;
      for (const p of parent.plan) {
        const v = tasks[p.id];
        if (!v) continue;
        out.push({
          id: p.id,
          dependsOn: p.dependsOn,
          phase: this.#phase(v),
          priority: parent.task.priority as Priority,
          adapter: this.#tierFor(kinds.get(p.id)).adapter,
          order: order++,
        });
      }
    }
    return out;
  }

  #phase(v: TaskView): SchedulableSubtask['phase'] {
    if (this.#runs.has(v.task.id)) return 'running';
    if (v.state === 'completed') return 'done';
    if (TERMINAL.has(v.state)) return 'failed';
    if (v.state === 'input_required') {
      // With no session open and every escalation answered, it runs again; the answers go into
      // the first message of the new session.
      const open = [...this.#state().escalations.values()].some(
        (x) => x.taskId === v.task.id && !x.resolved,
      );
      return open || this.#overBudget(v.task.id) || this.#unpricedPending(v.task.id)
        ? 'blocked'
        : 'pending';
    }
    if (WAITING.has(v.state)) return 'blocked';
    // A spent hard cap holds every sub-task it covers until the user raises it, and an unpriced
    // model holds its sub-tasks until the user says whether to run it (#35).
    if (this.#overBudget(v.task.id) || this.#unpricedPending(v.task.id)) return 'blocked';
    return 'pending';
  }

  #ready(): string[] {
    const w = this.#o.config.workers ?? {};
    return pickReady(
      this.#schedulable(),
      [...this.#runs.values()].map((r) => ({ adapter: r.adapterId })),
      { max: w.max ?? 4, ...(w.per_adapter ? { perAdapter: w.per_adapter } : {}) },
    );
  }

  #tierFor(kind: string | undefined): TierConfig & { role: string } {
    const tiers = this.#o.config.tiers ?? {};
    const review = kind === 'review' ? tiers.review : undefined;
    const tier = review ?? tiers.worker;
    if (!tier) throw new Error('config has no tiers.worker');
    return { ...tier, role: review ? 'review' : 'worker' };
  }

  /** Pending sub-tasks behind a failed one can never run: fail them. */
  #failBlocked(): void {
    const doomed = blockedByFailure(this.#schedulable());
    if (doomed.length === 0) return;
    this.#o.store.append(
      doomed.map((id) =>
        this.#env(id, 'task.status', {
          state: 'failed',
          message: 'a sub-task it depends on failed',
        }),
      ),
    );
  }

  /**
   * What each open parent task should be now: done when every sub-task completed, failed when
   * one failed for good and nothing else can run, waiting (input or auth) while a sub-task waits
   * on the user, otherwise working.
   */
  #parentUpdates(v: View): { parent: TaskView; subs: TaskView[]; state: TaskState }[] {
    const out: { parent: TaskView; subs: TaskView[]; state: TaskState }[] = [];
    for (const parent of Object.values(v.tasks)) {
      if (parent.task.parentId || !parent.plan || TERMINAL.has(parent.state)) continue;
      const subs = parent.plan
        .map((p) => v.tasks[p.id])
        .filter((t): t is TaskView => t !== undefined);
      if (subs.length !== parent.plan.length) continue;
      let state: TaskState;
      if (subs.every((t) => t.state === 'completed')) state = 'completed';
      else if (subs.every((t) => TERMINAL.has(t.state))) state = 'failed';
      else state = subs.find((t) => WAITING.has(t.state))?.state ?? 'working';
      if (state !== parent.state) out.push({ parent, subs, state });
    }
    return out;
  }

  async #rollUp(gen: number): Promise<void> {
    const updates = this.#parentUpdates(this.#state());
    // Waiting and working states first, as they are now: the awaits below must not make them stale.
    for (const { parent, state } of updates) {
      if (!TERMINAL.has(state)) {
        this.#o.store.append(this.#env(parent.task.id, 'task.status', { state }));
      }
    }
    for (const update of updates) {
      if (!this.#live(gen) || !TERMINAL.has(update.state)) continue;
      // Still due after the awaits of earlier parents?
      const fresh = this.#parentUpdates(this.#state()).find(
        (u) => u.parent.task.id === update.parent.task.id && u.state === update.state,
      );
      if (!fresh) continue;
      const { parent, subs, state } = fresh;
      // The latest result of each sub-task, not earlier failed attempts.
      const results = subs
        .map((t) =>
          this.#o.store
            .query({ taskId: t.task.id, typePrefix: 'task.result' })
            .map((e) => e.envelope.data as SummaryPacket)
            .at(-1),
        )
        .filter((r): r is SummaryPacket => r !== undefined);
      const done = state === 'completed';
      // The parent's branch gets the work of every sub-task (#134).
      const published = done ? await this.#publish(parent.task.id, results) : undefined;
      if (!this.#live(gen)) return;
      // Canceled while its work was being published (#202): it keeps that state.
      if (this.#ended(parent.task.id)) continue;
      const statuses = results.map((r) => r.verification?.status);
      const verification: VerificationStatus =
        !done || statuses.includes('failed')
          ? 'failed'
          : statuses.some((s) => s !== 'passed')
            ? 'not_run'
            : 'passed';
      const failed = subs.filter((t) => t.state !== 'completed').length;
      const summary: SummaryPacket = {
        v: 1,
        taskId: parent.task.id,
        createdAt: this.#now().toISOString(),
        outcome: done ? 'completed' : 'failed',
        summary: [
          ...subs.map((t) => `${t.task.id} ${t.state}: ${t.task.goal}`),
          // Plainly, when the work was not (fully) checked (#261).
          ...results
            .filter((r) => r.outcome === 'completed' && r.verification?.status !== 'passed')
            .map(
              (r) =>
                `${r.taskId}: ${verifyNote(r.verification?.status ?? 'not_run', r.verification?.notes)}`,
            ),
          ...(published?.ref
            ? [`Combined work: ${published.ref.replace(/^refs\/heads\//, '')}`]
            : []),
        ].join('\n'),
        filesTouched: [...new Set(results.flatMap((r) => r.filesTouched ?? []))],
        commits: [
          ...new Set([
            ...results.flatMap((r) => r.commits ?? []),
            ...(published?.commit ? [published.commit] : []),
          ]),
        ],
        verification: {
          status: verification,
          commands: [...new Set(results.flatMap((r) => r.verification?.commands ?? []))],
        },
        openQuestions: [
          ...results.flatMap((r) => r.openQuestions ?? []),
          ...(published?.question ? [published.question] : []),
        ],
        ...(published?.commit && published.ref
          ? { published: { ref: published.ref, commit: published.commit } }
          : {}),
      };
      this.#o.store.append([
        this.#env(parent.task.id, 'task.result', summary),
        this.#env(parent.task.id, 'task.status', {
          state,
          ...(done ? {} : { message: `${failed} sub-task(s) failed` }),
        }),
      ]);
    }
  }

  // ---- target (#219) --------------------------------------------------------------------

  /**
   * Record where a task starts and lands, once, before it is planned: the repo's checked-out branch
   * and commit now. Sub-tasks without dependencies start from that commit, so the user switching
   * branch mid-task moves none of them. Without `Workspaces.head` nothing is recorded and
   * sub-tasks start where the main checkout is when they start, as before. If it fails, it throws,
   * and planning fails with its message: no checkout could be made there either.
   */
  async #pinTarget(taskId: string, dropped: () => boolean): Promise<void> {
    if (this.#target(taskId) || !this.#o.workspaces.head) return;
    let head: { branch?: string; commit: string };
    try {
      head = await this.#o.workspaces.head();
    } catch (err) {
      throw new Error(`cannot tell which branch the task targets: ${(err as Error).message}`);
    }
    // Canceled, or the Mini-conductor stopped, meanwhile: nothing more is written for it.
    if (dropped() || this.#target(taskId)) return;
    const target = TaskTarget.safeParse(head);
    if (!target.success) throw new Error('cannot tell which branch the task targets');
    // The ref first (#236): git gc then never prunes the commit, even if the branch is rewritten.
    try {
      await this.#o.workspaces.pin?.(taskId, target.data.commit);
    } catch (err) {
      throw new Error(`cannot hold the task's target commit: ${(err as Error).message}`);
    }
    if (dropped() || this.#target(taskId)) {
      // Not recorded, so nothing else would find this ref to delete it (#247).
      if (!this.#target(taskId)) {
        await this.#o.workspaces
          .unpin?.([{ taskId, commit: target.data.commit }])
          .catch((err: unknown) => this.#problem('unpin', err, { taskId }));
      }
      return;
    }
    this.#o.store.append(this.#env(taskId, 'task.target', target.data));
  }

  #target(taskId: string): TaskTarget | undefined {
    const last = this.#o.store.query({ taskId, typePrefix: 'task.target' }).at(-1)?.envelope.data;
    const parsed = TaskTarget.safeParse(last);
    return parsed.success ? parsed.data : undefined;
  }

  #rootOf(taskId: string): string {
    const tasks = this.#state().tasks;
    let id = taskId;
    for (let parent = tasks[id]?.task.parentId; parent; parent = tasks[id]?.task.parentId) {
      id = parent;
    }
    return id;
  }

  // ---- landed results (#210) ------------------------------------------------------------

  #sweep(): void {
    // One per generation: a sweep left over from before a stop exits at its next liveness check.
    if (!this.#started || this.#sweepingGen === this.#gen) return;
    const gen = this.#gen;
    this.#sweepingGen = gen;
    this.#track(
      this.#sweepLanded(gen)
        .then(() => this.#sweepIdle(gen))
        .then(() => this.#sweepPins(gen))
        .finally(() => {
          if (this.#sweepingGen === gen) this.#sweepingGen = undefined;
        }),
    );
  }

  /**
   * Free the Worker checkouts of finished tasks whose result landed in its target (#210), when
   * `worktrees.remove_merged` is on. The user merges outside Tacet, so this looks again on a slow
   * timer: for each completed task with a published result and a checkout left, it records
   * `task.landed` once the result is merged or squash-merged into the branch its checkouts started
   * from (only when they all agree on one), then removes each checkout with the result as landed.
   * The worktree manager still keeps any with local files or work the result does not contain.
   */
  async #sweepLanded(gen: number): Promise<void> {
    if (this.#o.config.worktrees?.remove_merged === false) return;
    const integrator = this.#o.integrator;
    if (!integrator?.landed) return;
    const v = this.#state();
    const inUse = () =>
      new Set([...[...this.#runs.values()].map((r) => r.workspace.id), ...this.#closing]);
    for (const root of Object.values(v.tasks)) {
      if (!this.#live(gen)) return;
      if (root.task.parentId || root.state !== 'completed') continue;
      const result = this.#o.store
        .query({ taskId: root.task.id, typePrefix: 'task.result' })
        .at(-1)?.envelope;
      const published = (result?.data as SummaryPacket | undefined)?.published;
      if (!result || !published) continue;
      const subs = new Set(
        Object.values(v.tasks)
          .filter((t) => t.task.parentId === root.task.id)
          .map((t) => t.task.id),
      );
      const sessions = [...v.sessions.values()].filter((s) => subs.has(s.taskId));
      const busy = inUse();
      const workspaceIds = [
        ...new Set(sessions.flatMap((s) => (s.workspaceId ? [s.workspaceId] : []))),
      ].filter((id) => !busy.has(id));
      const left: string[] = [];
      for (const id of workspaceIds) if (await this.#o.workspaces.get(id)) left.push(id);
      if (left.length === 0 || !this.#live(gen)) continue;

      // The target recorded when the task started (#219); older tasks: the one branch their
      // checkouts agree they started from.
      const pinned = this.#target(root.task.id);
      const recorded = this.#o.store
        .query({ taskId: root.task.id, typePrefix: 'task.landed' })
        .some((e) => (e.envelope.data as { commit?: unknown }).commit === published.commit);
      if (!recorded) {
        const branches = pinned
          ? new Set(pinned.branch ? [pinned.branch] : [])
          : new Set(sessions.flatMap((s) => (s.baseBranch ? [s.baseBranch] : [])));
        // No target (a task started on a detached HEAD), or sub-tasks that started from different
        // branches: nothing to compare.
        if (branches.size !== 1) continue;
        const target = `refs/heads/${[...branches][0]}`;
        let landed: Awaited<ReturnType<NonNullable<Integrator['landed']>>>;
        try {
          landed = await integrator.landed(published.commit, target);
        } catch (err) {
          this.#problem('landed', err, { taskId: root.task.id, gen });
          continue;
        }
        if (!landed || !this.#live(gen)) continue;
        this.#o.store.append({
          ...this.#env(root.task.id, 'task.landed', {
            commit: published.commit,
            target,
            how: landed.how,
            ...(landed.landedAs ? { landedAs: landed.landedAs } : {}),
          }),
          causationId: result.id,
        });
      }
      for (const id of left) {
        if (!this.#live(gen) || inUse().has(id)) continue;
        const superseded = await this.#supersededIn(id, sessions);
        if (!this.#live(gen) || inUse().has(id)) continue;
        // Kept (local files, or work none of these contain) until the user forces it.
        await this.#o.workspaces
          .remove(id, { landed: [published.commit, ...superseded] })
          .catch((err: unknown) => {
            // Kept for its work is the rule working; anything else is a problem (#254).
            if ((err as Error)?.name !== 'WorktreeKeptError') {
              this.#problem('landed', err, { taskId: root.task.id, workspaceId: id, gen });
            }
          });
      }
    }
  }

  /**
   * Delete the pin ref of each finished task (#247): a task's pinned target (#236) is where its new
   * checkouts start, and a finished task (completed, failed, canceled or rejected) starts none.
   * Its live checkouts keep their own commits, and its result branch its result. Each task once per
   * process; a ref moved since (`unpin` deletes only one holding the pinned commit) is kept.
   */
  async #sweepPins(gen: number): Promise<void> {
    const unpin = this.#o.workspaces.unpin?.bind(this.#o.workspaces);
    if (!unpin || !this.#live(gen)) return;
    const done: string[] = [];
    const pins: Array<{ taskId: string; commit: string }> = [];
    for (const t of Object.values(this.#state().tasks)) {
      const id = t.task.id;
      if (t.task.parentId || !TERMINAL.has(t.state) || this.#unpinned.has(id)) continue;
      done.push(id);
      const target = this.#target(id);
      if (target) pins.push({ taskId: id, commit: target.commit });
    }
    if (done.length === 0) return;
    try {
      // One read of the refs for all of them: a start with many finished tasks stays cheap.
      await unpin(pins);
    } catch (err) {
      // Tried again at the next sweep; recorded once (#254).
      this.#problem('unpin', err, { gen });
      return;
    }
    for (const id of done) this.#unpinned.add(id);
  }

  /**
   * Remove Worker checkouts not used for `worktrees.idle_days` (#238; 0 turns it off), after the
   * landed sweep. A checkout's last use is its sessions' newest `worker.*` event. Skipped: one in
   * use (a running or closing session), one whose task is unfinished, and, with
   * `worktrees.remove_merged: false` (the user keeps finished work's checkouts), one whose task
   * completed. The worktree manager keeps any with local files or unintegrated work.
   */
  async #sweepIdle(gen: number): Promise<void> {
    const days = this.#o.config.worktrees?.idle_days ?? 7;
    const gc = this.#o.workspaces.gc?.bind(this.#o.workspaces);
    if (!gc || days <= 0 || !this.#live(gen)) return;
    const v = this.#state();
    const keepCompleted = this.#o.config.worktrees?.remove_merged === false;
    const lastActivity = new Map<string, number>();
    const active = new Set([
      ...[...this.#runs.values()].map((r) => r.workspace.id),
      ...this.#closing,
    ]);
    for (const s of v.sessions.values()) {
      if (!s.workspaceId) continue;
      // An unfinished task may still resume in it, however long it waits (an open escalation).
      const root = v.tasks[this.#rootOf(s.taskId)];
      if (!root || !TERMINAL.has(root.state)) active.add(s.workspaceId);
      else if (keepCompleted && root.state === 'completed') active.add(s.workspaceId);
      if (s.activeAt === undefined) continue;
      lastActivity.set(s.workspaceId, Math.max(lastActivity.get(s.workspaceId) ?? 0, s.activeAt));
    }
    let result: Awaited<ReturnType<typeof gc>>;
    try {
      result = await gc({
        olderThanMs: days * 86_400_000,
        activeWorktreeIds: [...active],
        lastActivity,
      });
    } catch (err) {
      this.#problem('gc', err, { gen });
      return;
    }
    for (const f of result.failed ?? []) {
      this.#problem('gc', new Error(f.message), { workspaceId: f.id, gen });
    }
  }

  /**
   * Owner decision on #210: a commit integrated and then replaced by a later integration counts as
   * covered once its task landed. Narrowed so it never frees work that did not land: only commits
   * of a session that ran in this checkout, replaced by that same session's next integration, and
   * only as an amend does (the same first parent), never unrelated work after a reset. Reflog
   * reachability alone never counts.
   */
  async #supersededIn(workspaceId: string, sessions: readonly SessionRecord[]): Promise<string[]> {
    const replaces = this.#o.integrator?.replaces?.bind(this.#o.integrator);
    if (!replaces) return [];
    const superseded: string[] = [];
    const workspace = await this.#o.workspaces.get(workspaceId);
    if (!workspace) return [];
    for (const s of sessions) {
      if (s.workspaceId !== workspaceId) continue;
      const integrated = this.#o.store
        .query({ sessionId: s.sessionId, typePrefix: 'worker.integrated' })
        .map((e) => e.envelope.data as { sessionId?: unknown; commit?: unknown })
        .filter((d) => d.sessionId === s.sessionId && typeof d.commit === 'string')
        .map((d) => d.commit as string);
      for (let i = 0; i + 1 < integrated.length; i += 1) {
        const [earlier, later] = [integrated[i], integrated[i + 1]] as [string, string];
        if (await replaces(earlier, later, workspace).catch(() => false)) {
          superseded.push(earlier);
        }
      }
    }
    return superseded;
  }

  /**
   * Combine the sub-tasks' work into the task's result branch (#134). Sub-tasks with no
   * dependency between them can conflict; then nothing is published and the user is told which
   * files, in the result's open questions.
   */
  async #publish(
    taskId: string,
    results: SummaryPacket[],
  ): Promise<{ commit?: string; ref?: string; question?: string } | undefined> {
    const integrator = this.#o.integrator;
    const commits = results.flatMap((r) => r.commits?.slice(-1) ?? []);
    if (!integrator || commits.length === 0) return undefined;
    try {
      const commit = await integrator.combine(commits);
      if (!commit) return undefined;
      return { commit, ref: await integrator.publish(taskId, commit) };
    } catch (err) {
      this.#errors.push(err);
      if (err instanceof MergeConflictError) {
        return {
          question: `The sub-tasks' work conflicts (${fileList(err.files)}), so it was not combined into one branch. Merge the sub-task branches by hand.`,
        };
      }
      return {
        question: `Combining the sub-tasks' work failed: ${redactSecrets((err as Error).message)}`,
      };
    }
  }

  /**
   * The sub-tasks `subtaskId` depends on, directly or not, from its parent's plan: direct ones
   * first. Indirect ones count because a sub-task that commits nothing (a review) has no commit
   * of its own to carry its dependencies' work forward.
   */
  #dependencies(subtaskId: string): string[] {
    const v = this.#state();
    const parentId = v.tasks[subtaskId]?.task.parentId;
    const plan = parentId ? v.tasks[parentId]?.plan : undefined;
    const deps = (id: string) => plan?.find((p) => p.id === id)?.dependsOn ?? [];
    const out: string[] = [];
    const queue = [...deps(subtaskId)];
    while (queue.length > 0) {
      const id = queue.shift() as string;
      if (id === subtaskId || out.includes(id)) continue;
      out.push(id);
      queue.push(...deps(id));
    }
    return out;
  }

  /** The commit holding a completed sub-task's work, if it made one. */
  #resultCommit(subtaskId: string): string | undefined {
    return this.#o.store
      .query({ taskId: subtaskId, typePrefix: 'task.result' })
      .map((e) => e.envelope.data as SummaryPacket)
      .filter((r) => r.outcome === 'completed')
      .at(-1)
      ?.commits?.at(-1);
  }

  /**
   * Where a new checkout of `subtaskId` starts (#134): the combined work of the sub-tasks it
   * depends on, or the task's pinned target (#219; older tasks: the main branch). When their work conflicts, the user is asked first
   * (undefined: nothing runs). Once they answered, it starts from the first dependency's work,
   * and the Worker is told to merge the rest.
   */
  async #startingPoint(
    subtaskId: string,
    gen: number,
  ): Promise<{ commit?: string; notes: string[] } | undefined> {
    const integrator = this.#o.integrator;
    const deps = this.#dependencies(subtaskId)
      .map((id) => ({ id, commit: this.#resultCommit(id) }))
      .filter((d): d is { id: string; commit: string } => d.commit !== undefined);
    if (!integrator || deps.length === 0) {
      // Nothing to combine: the task's pinned target, wherever the main checkout is now (#219).
      const target = this.#target(this.#rootOf(subtaskId));
      return { ...(target ? { commit: target.commit } : {}), notes: [] };
    }
    try {
      const commit = await integrator.combine(deps.map((d) => d.commit));
      this.#combineFailures.delete(subtaskId);
      return { ...(commit !== undefined ? { commit } : {}), notes: [] };
    } catch (err) {
      if (!this.#live(gen) || this.#ended(subtaskId)) return undefined;
      this.#errors.push(err);
      if (!(err instanceof MergeConflictError)) {
        // A git error (a timeout, say) may pass: try again on later ticks, a few times.
        const n = (this.#combineFailures.get(subtaskId) ?? 0) + 1;
        this.#combineFailures.set(subtaskId, n);
        if (n >= (this.#o.config.workers?.max_attempts ?? 3)) {
          this.#combineFailures.delete(subtaskId);
          this.#o.store.append(
            this.#env(subtaskId, 'task.status', {
              state: 'failed',
              message: `combining the work it depends on failed: ${redactSecrets((err as Error).message)}`,
            }),
          );
        }
        return undefined;
      }
      const key = `tacet:merge-conflict:${deps.map((d) => d.commit).join(',')}`;
      const [first, ...rest] = deps as [{ id: string; commit: string }, ...typeof deps];
      // Only the Mini-conductor's own question (no Worker session) counts.
      const answer = [...this.#state().escalations.values()].find(
        (x) => x.taskId === subtaskId && x.contextRef === key && !x.sessionId && x.resolved,
      );
      if (answer) {
        return {
          commit: first.commit,
          notes: [
            `Your checkout started from the work of ${first.id} only. The work of ${rest.map((d) => d.id).join(', ')}, which this sub-task also depends on, conflicts with it (${fileList(err.files)}). Unless your HEAD already has them, first merge these commits into it with git and resolve the conflicts: ${rest.map((d) => d.commit).join(' ')}.`,
            // A retry or a new session after the answer went out still needs it.
            ...(answer.delivered && answer.answer
              ? [`The user's guidance on the conflict: ${answer.answer}`]
              : []),
          ],
        };
      }
      this.#raise(
        subtaskId,
        `The work of ${deps.map((d) => d.id).join(', ')}, which ${subtaskId} depends on, conflicts (${fileList(err.files)}). When you answer, ${subtaskId} starts from the work of ${first.id} and its Worker merges the rest and resolves the conflicts, with your answer as guidance.`,
        { urgency: 'normal', category: 'blocked', contextRef: key },
      );
      return undefined;
    }
  }

  /**
   * The repo's `policies` on a request the interim policy allows (ADR-004 D): until the worker
   * sandbox (#53) they only narrow it. `deny` refuses with the rule's reason. `ask` refuses too,
   * and raises one escalation per session and rule, which the user answers as a message to the
   * Worker; a Worker without the Mini-conductor's MCP tools (#184) gets no second escalation, as
   * its blocked turn already reports what was refused. `allow` grants nothing more.
   */
  #withPolicies(
    run: Run,
    toolName: string | undefined,
    d: ReturnType<typeof decideToolRequest>,
  ): ReturnType<typeof decideToolRequest> {
    if (!d.allow) return d;
    const tool = toolName ?? '';
    const verdict = evaluatePolicies(this.#o.config.policies ?? [], {
      tool,
      paths: d.paths,
      ...(d.roots ? { roots: d.roots } : {}),
    });
    if (!verdict || verdict.decision === 'allow') return d;
    // The repo's words, so capped: they go into the Worker's prompt as well as the log.
    const why = verdict.rule.reason?.trim().slice(0, 500);
    if (verdict.decision === 'deny') {
      return {
        allow: false,
        reason: redactSecrets(`a policy denies it${why ? `: ${why}` : ''}`),
        policy: 'deny',
      };
    }
    let asked = run.askedRules.get(verdict.index);
    let note = '';
    if (run.mcp) {
      if (asked === undefined) {
        const where = [...d.paths, ...(d.roots ?? [])].map((p) => p || '.').join(', ');
        asked = this.#ask(
          run,
          redactSecrets(
            `A Worker on ${run.subtaskId} asked to use ${tool} on ${where}, and a policy says to ask you first${why ? ` (${why})` : ''}. It was refused; the Worker is told your answer, and policies grant nothing until the worker sandbox (#53), so say what it should do instead.`,
          ).slice(0, 2000),
        );
        run.askedRules.set(verdict.index, asked);
        note = ` The user has been asked (escalation ${asked}); their answer will come as a message.`;
      } else if (this.#state().escalations.get(asked)?.resolved) {
        note = ` The user already answered about this (escalation ${asked}); follow that answer.`;
      } else {
        note = ` The user has been asked already (escalation ${asked}); their answer will come as a message.`;
      }
    }
    return {
      allow: false,
      reason: redactSecrets(`a policy asks the user first${why ? `: ${why}` : ''}`),
      policy: 'ask',
      ...(note ? { note } : {}),
    };
  }

  /**
   * An escalation about a Worker's tool request, for its session to be told the answer. The
   * sub-task waits for it at the end of the Worker's turn, as for any open escalation. Never
   * gated (ADR-004 E): the Mini-conductor raises it, not the Worker's `escalate`.
   */
  #ask(run: Run, question: string): string {
    const escalation = Escalation.parse({
      id: newUlid(this.#now().getTime()),
      taskId: run.subtaskId,
      sessionId: run.sessionId,
      ...(this.#o.repo !== undefined ? { repo: this.#o.repo } : {}),
      question,
      urgency: 'normal',
      category: 'help',
      createdAt: this.#now().toISOString(),
      status: 'pending',
    });
    this.#o.store.append(this.#env(run.subtaskId, 'escalation.raised', escalation, run.sessionId));
    return escalation.id;
  }

  /** The Mini-conductor's own escalation on `taskId`, which waits for it (`input_required`). */
  #raise(
    taskId: string,
    question: string,
    extra: Pick<Escalation, 'urgency'> & Partial<Pick<Escalation, 'category' | 'contextRef'>>,
    also: EventEnvelope[] = [],
    id: string = newUlid(this.#now().getTime()),
  ): string {
    const escalation = Escalation.parse({
      id,
      taskId,
      ...(this.#o.repo !== undefined ? { repo: this.#o.repo } : {}),
      question,
      ...extra,
      createdAt: this.#now().toISOString(),
      status: 'pending',
    });
    this.#o.store.append([
      this.#env(taskId, 'escalation.raised', escalation),
      this.#env(taskId, 'task.status', { state: 'input_required' }),
      ...also,
    ]);
    return escalation.id;
  }

  /**
   * A question still open on a canceled task is withdrawn (#362): one raised while the cancel ran
   * (a gated `escalate` that timed out after it, a budget question on a task being planned), or
   * left in a log written before #362.
   */
  #withdrawOnCanceled(): void {
    if (!this.#started) return;
    const v = this.#state();
    const events: EventEnvelope[] = [];
    for (const x of v.escalations.values()) {
      if (!x.resolved && v.tasks[x.taskId]?.state === 'canceled') {
        events.push(...withdrawEvents(x, (...a) => this.#env(...a)));
      }
    }
    if (events.length > 0) this.#o.store.append(events);
  }

  // ---- Budgets (#35) -------------------------------------------------------------------------

  /** The cap on a budget instance, or undefined when there is none: a raise wins, then config. */
  #capFor(scope: BudgetScope, key: string): number | undefined {
    // Folded on from the last call (#342), as in `#overBudget`, not a whole view of the log.
    const ledger = liveReplay(this.#o.store, tableLedgerProjection(this.#pricing));
    const usd =
      scope === 'task'
        ? liveReplay(this.#o.store, tasksProjection).tasks[key]?.task.budget?.usd
        : undefined;
    return capOf(ledger, scope, key, this.#o.config.budget, usd);
  }

  /**
   * What other repos spent this month, for the machine-wide month cap (owner decision (a) on #35):
   * the sum over every repo registered with the Conductor, read from their logs, read-only.
   * Undefined when this repo is not registered: the cap then counts this repo alone.
   */
  #elsewhere(month: string): number {
    try {
      return this.#o.monthSpendElsewhere?.(month) ?? 0;
    } catch (err) {
      this.#errors.push(err);
      return 0;
    }
  }

  /**
   * The cap `taskId` is over, if any: its root task's (`task.budget.usd`, else
   * `budget.per_task_usd`), today's (UTC, `budget.per_day_usd`, this repo) or this month's
   * (`budget.api_key_per_month_usd`, every registered repo), counting known spend. A cap recorded
   * as exceeded stays so until the user raises it, even if the config raises it meanwhile.
   */
  #overBudget(taskId: string): Omit<BudgetExceeded, 'escalationId'> | undefined {
    // The ledger alone, folded on from the last check (#342): the gate asks this on every
    // escalation, and a whole view of the log is more than it needs.
    const ledger = liveReplay(this.#o.store, tableLedgerProjection(this.#pricing));
    const root = rootTaskId(taskId);
    const now = this.#now().toISOString();
    const day = now.slice(0, 10);
    const month = now.slice(0, 7);
    const checks: [BudgetScope, string, Spend | undefined, number][] = [
      ['task', root, ledger.tasks[root], 0],
      ['day', day, ledger.days[day], 0],
      ['month', month, ledger.months[month], this.#elsewhere(month)],
    ];
    for (const [scope, key, spend, more] of checks) {
      const cap = this.#capFor(scope, key);
      if (cap === undefined) continue;
      const spentUsd = Math.round(((spend?.usd ?? 0) + more) * 1e6) / 1e6;
      if (spentUsd >= cap || ledger.exceeded[budgetKey(scope, key)]) {
        return {
          scope,
          key,
          capUsd: cap,
          spentUsd,
          ...(spend?.unpricedTokens ? { unpricedTokens: spend.unpricedTokens } : {}),
        };
      }
    }
    return undefined;
  }

  /**
   * The tightest of the root task's, today's and this month's budgets for a session profile
   * (#356): the one with the smaller share left, by the ledger's spend. Nothing when none has a
   * cap.
   */
  #headroom(taskId: string): { headroom?: NonNullable<ProfileInput['headroom']> } {
    // The same fold `#capFor` reads, so spend and cap agree.
    const ledger = liveReplay(this.#o.store, tableLedgerProjection(this.#pricing));
    const root = rootTaskId(taskId);
    const now = this.#now().toISOString();
    const day = now.slice(0, 10);
    const month = now.slice(0, 7);
    let best: NonNullable<ProfileInput['headroom']> | undefined;
    // The month's cap counts every repo registered with the Conductor, as the hard cap does.
    for (const [scope, key, spent] of [
      ['task', root, ledger.tasks[root]?.usd ?? 0],
      ['day', day, ledger.days[day]?.usd ?? 0],
      ['month', month, (ledger.months[month]?.usd ?? 0) + this.#elsewhere(month)],
    ] as const) {
      const capUsd = this.#capFor(scope, key);
      if (capUsd === undefined || capUsd <= 0) continue;
      const leftUsd = Math.round((capUsd - spent) * 1e6) / 1e6;
      if (!best || leftUsd / capUsd < best.leftUsd / best.capUsd) {
        best = { scope, leftUsd, capUsd };
      }
    }
    return best ? { headroom: best } : {};
  }

  /** Any hard cap applies to `taskId` at all (for the unpriced-model question). */
  #anyCap(taskId: string): boolean {
    const now = this.#now().toISOString();
    return (
      this.#capFor('task', rootTaskId(taskId)) !== undefined ||
      this.#capFor('day', now.slice(0, 10)) !== undefined ||
      this.#capFor('month', now.slice(0, 7)) !== undefined
    );
  }

  /**
   * A tier's model when its cost cannot be known (owner decision (c) on #35): its adapter reports
   * no cost and no price is known for the model today. The tier's model is the profile's
   * (`chooseProfile`); with none, the vendor's default, named `default@<adapter>`.
   */
  #unpricedTier(tier: TierConfig, worker: boolean): string | undefined {
    const adapter = this.#o.adapters[tier.adapter]?.adapter;
    if (adapter?.capabilities().usage.cost !== 'none') return undefined;
    // Workers run on the profile's model, `models[0]` when only a list is set; the planner, the
    // gate's reasoning and the reviewer are given `model` only, else the vendor's default.
    const model = worker ? (tier.model ?? tier.models?.[0]) : tier.model;
    if (priceOn(model, this.#now().toISOString().slice(0, 10), this.#pricing)) return undefined;
    return model ?? `default@${tier.adapter}`;
  }

  /**
   * The models whose cost cannot be known that working on `taskId` would run, when a cap applies:
   * for a root task, its planner's; for a sub-task, its Worker's, the escalation gate's reasoning
   * and the reviewer's. Empty when every cost is known or nothing caps it.
   */
  #unpricedModels(taskId: string): string[] {
    if (!this.#anyCap(taskId)) return [];
    const v = this.#state();
    const tiers: [TierConfig, boolean][] = [];
    if (!v.tasks[taskId]?.task.parentId) {
      if (this.#o.plannerTier) tiers.push([this.#o.plannerTier, false]);
    } else {
      tiers.push([this.#tierFor(v.kinds.get(taskId)), true]);
      if (this.#o.reasonerTier) tiers.push([this.#o.reasonerTier, false]);
      const review = this.#o.config.tiers?.review;
      if (this.#o.config.review?.enabled && this.#o.reviewer && review) tiers.push([review, false]);
    }
    const out = new Set<string>();
    for (const [t, worker] of tiers) {
      const m = this.#unpricedTier(t, worker);
      if (m !== undefined) out.add(m);
    }
    return [...out];
  }

  /** Waiting on the user's answer about an unpriced model: not started, and not failed. */
  #unpricedPending(taskId: string): boolean {
    const { unpriced } = this.#state().ledger;
    return this.#unpricedModels(taskId).some((m) => unpriced[m]?.allowed === undefined);
  }

  /** An unpriced model the user chose not to run that working on `taskId` needs. */
  #unpricedRefused(taskId: string): string | undefined {
    const { unpriced } = this.#state().ledger;
    return this.#unpricedModels(taskId).find((m) => unpriced[m]?.allowed === false);
  }

  /**
   * A budget question still being asked: raised, not answered, and on a task that has not ended.
   * One on a task that was canceled meanwhile is asked again on a task still waiting for it.
   */
  #asking(escalationId: string | undefined): boolean {
    const v = this.#state();
    const x = escalationId ? v.escalations.get(escalationId) : undefined;
    if (!x || x.resolved) return false;
    const state = v.tasks[x.taskId]?.state;
    return state === undefined || !TERMINAL.has(state);
  }

  /** Retire a budget question left on a task that has ended, when it is asked again elsewhere. */
  #retire(escalationId: string | undefined, why: string): EventEnvelope[] {
    const x = escalationId ? this.#state().escalations.get(escalationId) : undefined;
    if (!x || x.resolved) return [];
    return [
      this.#env(x.taskId, 'escalation.resolved', {
        escalationId: x.id,
        answer: why,
        source: 'mini',
      }),
      this.#env(x.taskId, 'escalation.delivered', { escalationId: x.id }),
    ];
  }

  /**
   * Fail safe on the hard caps (#35): once spend reaches one, stop every Worker and planner it
   * covers (its root task's, or all of today's or this month's), start none, and ask the user,
   * once per cap, to raise it. Also: tell the user about soft thresholds (notify only), ask about
   * unpriced models before they run, retire questions about a day or month that has passed, and
   * read the answers. Run after every usage event and on every tick.
   */
  async #enforceBudgets(): Promise<void> {
    if (!this.#started) return;
    this.#readBudgetAnswers();
    this.#retireStaleBudgetQuestions();
    this.#notifyThresholds();
    const candidates = new Set<string>([...this.#runs.keys()]);
    for (const s of this.#schedulable()) {
      if (s.phase !== 'done' && s.phase !== 'failed') candidates.add(s.id);
    }
    for (const id of this.#planning) candidates.add(id);
    // Root tasks not planned yet: a spent cap or an unpriced planner holds them, and the question
    // is asked on the task itself.
    for (const t of Object.values(this.#state().tasks)) {
      if (!t.task.parentId && !TERMINAL.has(t.state) && t.plan === undefined) {
        candidates.add(t.task.id);
      }
    }
    const handled = new Set<string>();
    const stops: Promise<void>[] = [];
    for (const id of candidates) {
      const over = this.#overBudget(id);
      if (over) {
        const k = budgetKey(over.scope, over.key);
        if (handled.has(k)) continue;
        handled.add(k);
        const prior = this.#state().ledger.exceeded[k]?.escalationId;
        if (!this.#asking(prior)) {
          // The question and the record go in one batch: the record names the question.
          const escalationId = newUlid(this.#now().getTime());
          this.#raise(
            id,
            budgetQuestion(over),
            { urgency: 'high', category: 'blocked', contextRef: `tacet:budget:${k}` },
            [
              ...this.#retire(prior, `asked again on ${id}: the task it was asked on has ended`),
              this.#env(id, 'budget.exceeded', { ...over, escalationId }),
            ],
            escalationId,
          );
        }
        const covers = (taskId: string) => over.scope !== 'task' || rootTaskId(taskId) === over.key;
        for (const run of [...this.#runs.values()]) {
          if (covers(run.subtaskId)) {
            stops.push(
              this.#end(
                run,
                'budget',
                `stopped: the ${over.scope} budget ($${over.capUsd}) is spent`,
              ),
            );
          }
        }
        for (const [root, abort] of this.#planAborts) {
          if (covers(root)) {
            this.#budgetAborted.add(root);
            abort.abort();
          }
        }
        continue;
      }
      // Never run silently on a model whose cost cannot be known: ask once per model.
      if (this.#runs.has(id) || this.#planning.has(id)) continue;
      for (const model of this.#unpricedModels(id)) {
        if (handled.has(`unpriced:${model}`)) continue;
        const rec = this.#state().ledger.unpriced[model];
        if (rec && (rec.allowed !== undefined || this.#asking(rec.escalationId))) continue;
        handled.add(`unpriced:${model}`);
        const escalationId = newUlid(this.#now().getTime());
        this.#raise(
          id,
          unpricedQuestion(model),
          { urgency: 'high', category: 'blocked', contextRef: `tacet:budget:unpriced:${model}` },
          [
            ...this.#retire(
              rec?.escalationId,
              `asked again on ${id}: the task it was asked on has ended`,
            ),
            this.#env(id, 'budget.unpriced', { model, escalationId }),
          ],
          escalationId,
        );
      }
    }
    await Promise.all(stops);
  }

  /** One `budget.threshold` per soft threshold a root task's spend passed (notify only). */
  #notifyThresholds(): void {
    const thresholds = [...(this.#o.config.budget?.ask_thresholds_usd ?? [])].sort((a, b) => a - b);
    if (thresholds.length === 0) return;
    const { ledger } = this.#state();
    const events: EventEnvelope[] = [];
    for (const [root, spend] of Object.entries(ledger.tasks)) {
      const told = ledger.thresholds[budgetKey('task', root)] ?? [];
      for (const t of thresholds) {
        if (spend.usd >= t && !told.includes(t)) {
          events.push(
            this.#env(root, 'budget.threshold', {
              scope: 'task',
              key: root,
              thresholdUsd: t,
              spentUsd: spend.usd,
            }),
          );
        }
      }
    }
    if (events.length > 0) this.#o.store.append(events);
  }

  /**
   * A question about a day's or month's cap that has passed answers itself: the new day's (or
   * month's) cap applies, so the sub-task it held goes back to work rather than wait for an
   * answer that no longer matters.
   */
  #retireStaleBudgetQuestions(): void {
    const now = this.#now().toISOString();
    for (const rec of Object.values(this.#state().ledger.exceeded)) {
      // Read again per record: retiring one question changes what is open on its task.
      const v = this.#state();
      const current =
        rec.scope === 'day'
          ? now.slice(0, 10)
          : rec.scope === 'month'
            ? now.slice(0, 7)
            : undefined;
      if (current === undefined || rec.key === current) continue;
      const x = rec.escalationId ? v.escalations.get(rec.escalationId) : undefined;
      if (!x || x.resolved) continue;
      this.#o.store.append([
        this.#env(x.taskId, 'escalation.resolved', {
          escalationId: x.id,
          answer: `no longer needed: the ${rec.scope} (${rec.key}) is over, and the next one's cap applies`,
          source: 'mini',
        }),
        this.#env(x.taskId, 'escalation.delivered', { escalationId: x.id }),
        // Back to work only when nothing else is asked of the user on it.
        ...(v.tasks[x.taskId]?.state === 'input_required' &&
        ![...v.escalations.values()].some(
          (o) => o.id !== x.id && o.taskId === x.taskId && !o.resolved,
        )
          ? [this.#env(x.taskId, 'task.status', { state: 'working' })]
          : []),
      ]);
    }
  }

  /**
   * Read the user's answers to budget questions. For a spent cap, an answer that is only a dollar
   * amount above the spend raises it (`budget.raised`); anything else leaves it, and the next check
   * asks again. For an unpriced model, a plain yes allows it and anything else refuses it, for
   * this repo. Either way the answer is consumed here, so it never reaches a Worker.
   */
  #readBudgetAnswers(): void {
    const v = this.#state();
    for (const rec of Object.values(v.ledger.exceeded)) {
      const x = rec.escalationId ? v.escalations.get(rec.escalationId) : undefined;
      if (!x?.resolved || x.delivered) continue;
      const cap = parseUsd(x.answer);
      const consumed = this.#env(x.taskId, 'escalation.delivered', { escalationId: x.id });
      if (cap !== undefined && cap > rec.spentUsd) {
        this.#o.store.append([
          consumed,
          this.#env(x.taskId, 'budget.raised', {
            scope: rec.scope,
            key: rec.key,
            capUsd: cap,
            escalationId: x.id,
          }),
        ]);
      } else {
        this.#o.store.append(consumed);
      }
    }
    for (const rec of Object.values(v.ledger.unpriced)) {
      if (rec.allowed !== undefined || !rec.escalationId) continue;
      const x = v.escalations.get(rec.escalationId);
      if (!x?.resolved || x.delivered) continue;
      this.#o.store.append([
        this.#env(x.taskId, 'escalation.delivered', { escalationId: x.id }),
        this.#env(x.taskId, 'budget.unpriced', {
          model: rec.model,
          escalationId: x.id,
          allowed: isYes(x.answer),
        }),
      ]);
    }
  }

  // ---- Workers ---------------------------------------------------------------------------

  async #run(subtaskId: string, gen: number): Promise<void> {
    // A tick's ready list can outlive a cancellation made while an earlier run of it started.
    if (this.#runs.has(subtaskId) || !this.#live(gen) || this.#ended(subtaskId)) return;
    if (this.#overBudget(subtaskId) || this.#unpricedPending(subtaskId)) return;
    const unpriced = this.#unpricedRefused(subtaskId);
    if (unpriced) {
      this.#o.store.append(
        this.#env(subtaskId, 'task.status', {
          state: 'failed',
          message: `not run: the cost of ${unpriced} is not known, and you chose not to run it (#35)`,
        }),
      );
      return;
    }
    const v = this.#state();
    const view = v.tasks[subtaskId];
    if (!view) return;
    const history = [...v.sessions.values()].filter((s) => s.taskId === subtaskId);
    const failed = history.filter((s) => s.ended !== undefined && COUNTED.has(s.ended)).length;
    const maxAttempts = this.#o.config.workers?.max_attempts ?? 3;
    // A crash after the last failed attempt but before the terminal status: finish it now.
    if (failed >= maxAttempts) {
      this.#o.store.append(
        this.#env(subtaskId, 'task.status', {
          state: 'failed',
          message: `failed after ${failed} attempts`,
        }),
      );
      return;
    }
    const tier = this.#tierFor(v.kinds.get(subtaskId));
    const worker = this.#o.adapters[tier.adapter] as WorkerAdapter;
    // Model, effort and context window within the tier's bounds (#110); outside them, the
    // sub-task fails before any session starts.
    let profile: ChosenProfile;
    try {
      profile = chooseProfile({
        role: tier.role,
        tier,
        capabilities: worker.adapter.capabilities(),
        failedAttempts: failed,
        indivisible: v.indivisible.has(subtaskId),
        ...this.#headroom(subtaskId),
      });
    } catch (err) {
      this.#o.store.append(
        this.#env(subtaskId, 'task.status', {
          state: 'failed',
          message: `session profile refused: ${(err as Error).message}`,
        }),
      );
      return;
    }
    const last = history.at(-1);
    // Reuse the checkout of an earlier run: a restart or a retry continues the same work.
    // Never one whose checkout failed the integrity checks: that run gets a fresh checkout.
    const existing =
      last?.workspaceId && !last.refused
        ? await this.#o.workspaces.get(last.workspaceId)
        : undefined;
    const sessionId = randomUUID();
    // Worked out for a reused checkout too: it keeps its base, but its Worker may still have to
    // merge conflicting work (#134).
    const start = await this.#startingPoint(subtaskId, gen);
    if (!start || !this.#live(gen) || this.#runs.has(subtaskId)) return;
    const baseCommit = existing ? last?.baseCommit : start.commit;
    const notes = start.notes;
    // A new checkout is named after the session that first uses it, so a sub-task that needs a
    // fresh one (its last failed the integrity checks) never collides with its old one.
    const workspace = existing ?? (await this.#o.workspaces.create(sessionId, baseCommit));
    if (!this.#live(gen)) return;
    // A handoff not yet taken up seeds this session from its packet (#129); the session that
    // handed off is never resumed.
    const seed = v.pendingHandoffs.get(subtaskId);
    const resume =
      seed === undefined &&
      (last?.ended === 'restart' || last?.ended === 'budget') &&
      last.vendorSessionId !== undefined &&
      last.adapter === tier.adapter &&
      existing !== undefined &&
      worker.adapter.capabilities().resume
        ? { vendorSessionId: last.vendorSessionId }
        : undefined;
    // A session stopped for a restart that is not resumed after all (another adapter or
    // checkout now) never will be: its adapter may drop what it kept for that (#153). Nor is
    // one that handed off (#129); ending it live discards it too, but not when it ended at a
    // restart, and a second discard is harmless.
    if (
      !resume &&
      (last?.ended === 'restart' || last?.ended === 'handoff' || last?.ended === 'budget') &&
      last.vendorSessionId &&
      last.adapter
    ) {
      // Its own checkout, refused or not, locates its state; the new one only if that is gone.
      const old = last.workspaceId ? await this.#o.workspaces.get(last.workspaceId) : undefined;
      await this.#discard(last.adapter, last.vendorSessionId, (old ?? workspace).path);
      if (!this.#live(gen)) return;
    }
    // Canceled while the checkout was being made: start nothing (#202). Nor when a cap was spent
    // meanwhile (#35).
    if (this.#ended(subtaskId) || this.#overBudget(subtaskId)) return;
    // Intent first: a crash after this leaves a record of the session and its checkout.
    this.#o.store.append([
      this.#env(
        subtaskId,
        'worker.started',
        {
          sessionId,
          adapter: tier.adapter,
          ...(profile.model !== undefined ? { model: profile.model } : {}),
          workspaceId: workspace.id,
          attempt: failed + 1,
          ...(last ? { previousSessionId: last.sessionId } : {}),
          ...(baseCommit !== undefined ? { baseCommit } : {}),
          ...(workspace.baseBranch !== undefined ? { baseBranch: workspace.baseBranch } : {}),
        },
        sessionId,
      ),
      this.#env(subtaskId, 'worker.profile', { sessionId, ...profile }, sessionId),
      ...(view.state !== 'working'
        ? [this.#env(subtaskId, 'task.status', { state: 'working' })]
        : []),
    ]);
    let revoke = () => {};
    let mcpServerName = '';
    /** Set when the adapter refused a part with no fallback: the sub-task fails, no retry. */
    let profileRefused: string | undefined;
    let handle: SessionHandle;
    // Recorded before the vendor process exists, so a crash at any point after this leaves it
    // findable (#127).
    const marker = newWorkerMarker();
    this.#markers.set(sessionId, marker);
    // Wall-clock time, as the process table reports start times: not the log's clock.
    const scope = orphanScope(workspace.path);
    if (scope) this.#scopes.set(marker, scope);
    this.#saveMarkers();
    // A Worker whose adapter connects no MCP server gets no token and no MCP tools (#184). It can
    // still reach the Mini-conductor through its approval requests; one that has neither (a
    // generic PTY CLI) is refused, as it was when its adapter refused the MCP server.
    const caps = worker.adapter.capabilities();
    const mcp = caps.mcp;
    try {
      if (!mcp && caps.approvals !== 'roundtrip') {
        throw new Error(
          `${tier.adapter} has neither Tacet's MCP tools nor approval requests: it cannot run a Worker (#184)`,
        );
      }
      const minted = mcp
        ? this.#o.mcp.workerConfig({ workerSessionId: sessionId, taskId: subtaskId })
        : undefined;
      if (minted) {
        revoke = minted.revoke;
        mcpServerName = minted.config.name;
      }
      const launch = (p: ChosenProfile) =>
        worker.adapter.start({
          cwd: workspace.path,
          systemPrompt: mcp ? WORKER_SYSTEM_PROMPT : WORKER_SYSTEM_PROMPT_NO_TOOLS,
          ...(minted ? { mcpServers: [minted.config] } : {}),
          ...(p.model !== undefined ? { model: p.model } : {}),
          ...(p.effort !== undefined ? { effort: p.effort } : {}),
          ...(p.contextWindow !== undefined ? { contextWindow: p.contextWindow } : {}),
          ...(resume ? { resume } : {}),
          env: { [WORKER_MARKER_VAR]: marker },
        });
      // A refused part (#110) is logged and dropped or lowered, and the session started again:
      // a cost lever is not worth a failed attempt. A refused model has no fallback.
      for (;;) {
        try {
          handle = await launch(profile);
          break;
        } catch (err) {
          const field = refusedField(err);
          if (field === undefined || !this.#live(gen)) throw err;
          const message = redactSecrets((err as Error).message);
          this.#o.store.append(
            this.#env(
              subtaskId,
              'worker.profile',
              { sessionId, ...profile, refused: { field, message } },
              sessionId,
            ),
          );
          const next = afterRefusal(profile, field, tier.role, tier);
          if (!next) {
            profileRefused = `the adapter refused the ${field}: ${message}`;
            throw err;
          }
          profile = next;
          this.#o.store.append(
            this.#env(subtaskId, 'worker.profile', { sessionId, ...profile }, sessionId),
          );
        }
      }
    } catch (err) {
      revoke();
      // Whatever a failed start left running goes now, not at the next restart.
      this.#track(
        endMarkedProcesses([marker]).then(() => {
          if (this.#markers.delete(sessionId)) this.#saveMarkers();
        }),
      );
      // Canceled meanwhile: the cancellation already recorded this session's end (#202).
      if (!this.#live(gen) || this.#ended(subtaskId)) return;
      this.#errors.push(err);
      this.#o.store.append(
        this.#env(
          subtaskId,
          'worker.ended',
          { sessionId, reason: 'failed', message: redactSecrets((err as Error).message) },
          sessionId,
        ),
      );
      // A resume that failed is not tried again (the next run starts afresh): drop its state.
      if (resume) await this.#discard(tier.adapter, resume.vendorSessionId, workspace.path);
      if (profileRefused !== undefined) {
        // The same profile would be refused every time: fail now instead of using up retries.
        this.#o.store.append(
          this.#env(subtaskId, 'task.status', {
            state: 'failed',
            message: `session profile refused: ${profileRefused}`,
          }),
        );
        this.#kick();
        return;
      }
      this.#afterFailure(subtaskId);
      return;
    }
    if (!this.#live(gen) || this.#ended(subtaskId)) {
      // Stopped or canceled while the session started: give it back without registering it.
      // A cancellation already recorded its end.
      const canceled = this.#live(gen);
      revoke();
      await worker.adapter.close(handle).catch(() => {});
      if (this.#markers.delete(sessionId)) this.#saveMarkers();
      // A canceled session is never resumed: its vendor state can go (#153).
      if (canceled && handle.vendorSessionId) {
        await this.#discard(tier.adapter, handle.vendorSessionId, workspace.path);
      }
      return;
    }
    const spent = this.#overBudget(subtaskId);
    if (spent) {
      // A cap was spent while the session started (#35): end it before its first message. The end
      // is written first, so a cancel or a crash meanwhile cannot end it a second time. A resumed
      // session keeps the conversation it resumed, for the run after a raise; a fresh one, in
      // which nothing ran, gives its vendor state back.
      const keep = resume !== undefined && handle.vendorSessionId !== undefined;
      this.#o.store.append([
        ...(keep
          ? [
              this.#env(
                subtaskId,
                'worker.vendor_session',
                { sessionId, vendorSessionId: handle.vendorSessionId },
                sessionId,
              ),
            ]
          : []),
        this.#env(
          subtaskId,
          'worker.ended',
          {
            sessionId,
            reason: 'budget',
            message: `stopped: the ${spent.scope} budget ($${spent.capUsd}) is spent`,
          },
          sessionId,
        ),
      ]);
      revoke();
      await worker.adapter.close(handle).catch(() => {});
      if (this.#markers.delete(sessionId)) this.#saveMarkers();
      if (!keep && handle.vendorSessionId) {
        await this.#discard(tier.adapter, handle.vendorSessionId, workspace.path);
      }
      this.#kick();
      return;
    }
    const run: Run = {
      sessionId,
      subtaskId,
      adapterId: tier.adapter,
      handle,
      workspace,
      revoke,
      mcpServerName,
      mcp,
      refused: [],
      askedRules: new Map(),
      blockedInRow: 0,
      text: '',
      turnActive: true,
      settling: false,
      gone: new AbortController(),
      ...(baseCommit !== undefined ? { baseCommit } : {}),
      // Seeded now, also after a restart: the log's last event says nothing about this process.
      lastActivity: this.#now().getTime(),
      openTools: new Map(),
    };
    this.#runs.set(subtaskId, run);
    this.#noteVendorSession(run);
    this.#track(this.#consume(run, worker, gen));
    // Answers that came while no session was open go into the first message.
    const answers = this.#undelivered(subtaskId);
    try {
      // Composed inside the try: a prompt refused as unsafe ends the run like a failed send.
      const text = resume
        ? safePrompt([RESUME_PROMPT, ...answers.map((x) => answerText(x, mcp))], '\n\n')
        : workerPrompt(view.task, this.#lastFeedback(subtaskId), [
            ...(seed ? [mcp ? HANDOFF_NOTE : inlineHandoffNote(inlinePacket(seed.packet))] : []),
            ...(history.length > 0 && v.progress.has(subtaskId)
              ? [`Progress reported before: ${v.progress.get(subtaskId)}`]
              : []),
            ...notes,
            ...answers.map((x) => answerText(x, mcp)),
          ]);
      await worker.adapter.send(handle, { text });
      if (this.#live(gen)) {
        this.#markDelivered(run, answers);
        // Taken up only once its successor has it: a start that fails, or a session that ended
        // while its first message was on the way, keeps the seed (#129).
        if (seed && this.#runs.get(subtaskId) === run) {
          this.#o.store.append(
            this.#env(
              subtaskId,
              'handoff.accepted',
              { handoffId: seed.handoffId, sessionId },
              sessionId,
            ),
          );
        }
      }
    } catch (err) {
      if (!this.#live(gen)) return;
      this.#errors.push(err);
      await this.#end(run, 'failed', `could not send the first message: ${(err as Error).message}`);
      this.#afterFailure(subtaskId);
    }
  }

  #noteVendorSession(run: Run): void {
    const v = run.handle.vendorSessionId;
    if (v === undefined || this.#runs.get(run.subtaskId) !== run) return;
    if (this.#state().sessions.get(run.sessionId)?.vendorSessionId === v) return;
    this.#o.store.append(
      this.#env(
        run.subtaskId,
        'worker.vendor_session',
        { sessionId: run.sessionId, vendorSessionId: v },
        run.sessionId,
      ),
    );
  }

  async #consume(run: Run, worker: WorkerAdapter, gen: number): Promise<void> {
    let started = false;
    try {
      for await (const e of worker.adapter.events(run.handle)) {
        if (this.#runs.get(run.subtaskId) !== run || !this.#live(gen)) return;
        this.#record(run, e);
        run.lastActivity = this.#now().getTime();
        run.nudgedAt = undefined;
        if (e.t === 'tool.call') run.openTools.set(e.id, run.lastActivity);
        else if (e.t === 'tool.result') run.openTools.delete(e.id);
        else if (e.t === 'status' && e.state !== 'running') run.openTools.clear();
        if (e.t === 'approval.request') {
          // Calls to the Mini-conductor's own MCP tools are what a Worker is for. Otherwise the
          // interim policy until #25 (#200): file tools inside the Worker's own checkout only;
          // everything else is refused, and a refused Worker can escalate.
          const own = isOwnMcpTool(e, run.mcpServerName);
          const d = own
            ? undefined
            : this.#withPolicies(
                run,
                e.toolName,
                decideToolRequest(
                  {
                    adapterId: run.adapterId,
                    toolName: e.toolName,
                    input: (e.requestedGrant as { input?: unknown } | undefined)?.input,
                  },
                  run.workspace.path,
                ),
              );
          if (d && !d.allow)
            run.refused.push(`${e.toolName ?? 'a tool'}: ${d.reason}`.slice(0, 500));
          if (d) {
            // Owner decision on #200: refusals are summary-grade (kept and forwarded), allows are
            // transcript-grade (`agent.approval.decision`, dropped by retention).
            this.#o.store.append(
              this.#env(
                run.subtaskId,
                d.allow ? 'agent.approval.decision' : 'worker.approval',
                {
                  sessionId: run.sessionId,
                  requestId: e.id.slice(0, 200),
                  ...(e.toolName ? { toolName: e.toolName.slice(0, 200) } : {}),
                  decision: d.allow ? 'allowed' : 'refused',
                  reason: d.reason.slice(0, 2000),
                },
                run.sessionId,
              ),
            );
          }
          await worker.adapter.respond(
            run.handle,
            e.id,
            own || d?.allow
              ? { kind: 'allow_once', persist: false }
              : {
                  kind: 'reject',
                  persist: false,
                  message: run.mcp
                    ? d && !d.allow && d.policy === 'ask'
                      ? `Not approved: ${d.reason}.${d.note ?? ''} Meanwhile continue with work that does not need it, or end your turn.`
                      : d && !d.allow && d.policy === 'deny'
                        ? `Not approved: ${d.reason}. A repo policy refuses this; use the escalate tool if the task needs it.`
                        : `Not approved: ${d?.reason ?? 'unattended Worker'}. Unattended Workers may only use file tools inside their own checkout; use the escalate tool if you need more.`
                    : `Not approved: ${d?.reason ?? 'unattended Worker'}. If you cannot continue without it, end your turn saying what you need.`,
                },
          );
        } else if (e.t === 'status') {
          if (e.state === 'running') {
            if (!started) {
              run.refused = [];
              run.turnBase = run.commit;
            }
            started = true;
            run.turnActive = true;
          } else if (e.state === 'idle') {
            // Only the idle that ends a turn counts: adapters also report idle when they start.
            if (started) {
              started = false;
              run.turnActive = false;
              this.#noteVendorSession(run);
              await this.#turnEnded(run);
            }
          } else if (e.state === 'auth_required') {
            // A login problem, not a failed attempt: the user has to fix it (ADR-003 §4).
            this.#o.store.append(
              this.#env(run.subtaskId, 'task.status', {
                state: 'auth_required',
                message: 'the Worker adapter needs valid credentials',
              }),
            );
            await this.#end(run, 'canceled', 'auth required');
            return;
          } else if (e.state === 'error' || e.state === 'done') {
            await this.#end(run, 'failed', redactSecrets(e.message ?? `session ${e.state}`));
            this.#afterFailure(run.subtaskId);
            return;
          }
        }
      }
    } catch (err) {
      this.#errors.push(err);
    } finally {
      // However the event stream ended, a run still registered is over: free its slot and token.
      if (this.#runs.get(run.subtaskId) === run && this.#live(gen)) {
        await this.#end(run, 'failed', 'the Worker session ended unexpectedly');
        this.#afterFailure(run.subtaskId);
      }
    }
  }

  /** Store Worker events in the log, coalescing streamed text into one event per message. */
  #record(run: Run, e: AgentEvent): void {
    if (e.t === 'message.delta') {
      run.text += e.text;
      return;
    }
    const batch: EventEnvelope[] = [];
    if (run.text) {
      batch.push(
        this.#env(
          run.subtaskId,
          'agent.message.delta',
          { t: 'message.delta', text: run.text },
          run.sessionId,
        ),
      );
      run.lastMessage = run.text;
      run.text = '';
    }
    batch.push(this.#env(run.subtaskId, `agent.${e.t}`, e, run.sessionId));
    this.#o.store.append(batch);
    // Checked on every usage event, so a Worker overshoots a cap by one usage event at most (#35).
    if (e.t === 'usage') this.#track(this.#enforceBudgets());
  }

  async #turnEnded(run: Run): Promise<void> {
    if (run.settling || !this.#started) return;
    run.settling = true;
    let ended = false;
    try {
      // An answer that came while the turn ran: deliver it now and keep the session.
      if (this.#undelivered(run.subtaskId).length > 0) {
        run.settling = false;
        await this.#deliverAnswers(run);
        return;
      }
      const open = [...this.#state().escalations.values()].filter(
        (x) => x.taskId === run.subtaskId && !x.resolved,
      );
      if (open.length > 0) {
        // Waiting on a person can take long: bring the commits in now, so the repo's gc and fsck
        // keep working meanwhile. A failure here is logged, not counted.
        if (!(await this.#integrate(run, { bestEffort: true }))) {
          ended = true;
          return;
        }
        if (this.#runs.get(run.subtaskId) !== run || !this.#started) return;
        this.#o.store.append(this.#env(run.subtaskId, 'task.status', { state: 'input_required' }));
        return;
      }
      const view = this.#state().tasks[run.subtaskId];
      if (!view) return;
      // The Worker's commits come into the repo before its work is verified or built on.
      if (!(await this.#integrate(run))) {
        ended = true;
        return;
      }
      // Ended meanwhile (canceled, say): nothing more is run in its checkout.
      if (this.#runs.get(run.subtaskId) !== run || !this.#started) return;
      // A Worker that cannot run git gets its changes committed by Tacet (#260); a change Tacet
      // will not commit waits on the user, with the session kept for the answer.
      let committed: 'done' | 'waiting' | 'ended' | { failed: string };
      try {
        committed = await this.#commitFor(run, view.task);
      } catch (err) {
        if (!(err instanceof WorktreeRefusedError)) throw err;
        ended = true;
        await this.#refused(run);
        return;
      }
      if (committed === 'ended') {
        ended = true;
        return;
      }
      if (committed === 'waiting') return;
      if (typeof committed === 'object') {
        // As a failed integration: a failed attempt, retried in the same checkout.
        this.#o.store.append(
          this.#env(
            run.subtaskId,
            'task.result',
            this.#summary(run, 'failed', {
              status: 'failed',
              commands: [],
              notes: committed.failed,
            }),
          ),
        );
        ended = true;
        await this.#end(run, 'failed', 'integration failed');
        this.#afterFailure(run.subtaskId);
        return;
      }
      if (this.#runs.get(run.subtaskId) !== run || !this.#started) return;
      // Work left in the checkout, not in a commit, never reaches the repo (#261). With no commit
      // at all, the sub-task did not do its work: it fails, not retried (a Worker that cannot
      // commit, #260, would only fail again). A sub-task that changed nothing (a review) is fine.
      let left: Uncommitted;
      try {
        left = await this.#uncommitted(run);
      } catch (err) {
        if (!(err instanceof WorktreeRefusedError)) throw err;
        this.#errors.push(err);
        ended = true;
        await this.#refused(run);
        return;
      }
      if (this.#runs.get(run.subtaskId) !== run || !this.#started) return;
      // A Worker without Tacet's tools that was refused something and stopped with no work done
      // is blocked, not finished (#184): the Mini-conductor asks the user for it and keeps the
      // session for the answer, as the escalate tool would.
      if (
        !run.mcp &&
        run.refused.length > 0 &&
        run.commit === run.turnBase &&
        !('changes' in left && left.changes.length > 0) &&
        (this.#state().kinds.get(run.subtaskId) ?? 'implement') === 'implement'
      ) {
        run.blockedInRow += 1;
        // Owner decision on #324: after 2 in a row the Worker is stopped and the sub-task waits
        // for the user. Their answer starts a fresh session, with the answer in its first message.
        const stop = run.blockedInRow >= MAX_BLOCKED_IN_ROW;
        this.#raise(run.subtaskId, blockedQuestion(run, stop), {
          urgency: 'high',
          category: 'blocked',
        });
        run.refused = [];
        if (stop) {
          await this.#end(
            run,
            'finished',
            `stopped after ${run.blockedInRow} blocked turns in a row; waiting for the user`,
          );
        }
        return;
      }
      run.blockedInRow = 0;
      if (run.commit === undefined && 'changes' in left && left.changes.length > 0) {
        const notes = notIntegrated(run, left.changes);
        this.#o.store.append([
          this.#env(
            run.subtaskId,
            'task.result',
            this.#summary(run, 'failed', { status: 'not_run', commands: [], notes }),
          ),
          this.#env(run.subtaskId, 'task.status', { state: 'failed', message: notes }),
        ]);
        ended = true;
        await this.#end(run, 'failed', 'nothing was integrated');
        return;
      }
      // One round per check: the commands and the review of the same commit share it.
      const round = this.#verifyRounds(run);
      let verification: VerifyResult;
      try {
        verification = await this.#verify(run, view.task, round);
      } catch (err) {
        if (!(err instanceof WorktreeRefusedError)) throw err;
        ended = true;
        await this.#refused(run);
        return;
      }
      if (this.#runs.get(run.subtaskId) !== run || !this.#started) return;
      // Review only work whose commands did not fail: a reviewer cannot pass failing tests.
      if (verification.status !== 'failed') {
        const review = await this.#review(run, view.task, round);
        if (this.#runs.get(run.subtaskId) !== run || !this.#started) return;
        if (review) verification = withReview(verification, review);
      }
      if (verification.status === 'failed' && (await this.#sendFix(run, verification))) {
        // The same session fixes it: its next turn's end verifies again.
        return;
      }
      if (verification.status === 'failed') {
        this.#o.store.append(
          this.#env(run.subtaskId, 'task.result', this.#summary(run, 'failed', verification)),
        );
        ended = true;
        await this.#end(run, 'failed', 'verification failed');
        this.#afterFailure(run.subtaskId);
        return;
      }
      this.#o.store.append([
        this.#env(run.subtaskId, 'task.result', this.#summary(run, 'completed', verification)),
        this.#env(run.subtaskId, 'task.status', {
          state: 'completed',
          // Said where the state is read, not only in the result (#261): work not checked, no
          // change at all, or changes left out of the commit.
          ...completedNote(verification, run.commit !== undefined, left),
        }),
      ]);
      // Roll up and schedule dependents while the session closes.
      this.#kick();
      ended = true;
      await this.#end(run, 'finished');
    } finally {
      if (!ended) run.settling = false;
      this.#kick();
    }
  }

  #summary(run: Run, outcome: 'completed' | 'failed', result: VerifyResult): SummaryPacket {
    // What goes up is the verification, never the feedback meant for the Worker (8 KB of output).
    const verification: Verification = {
      status: result.status,
      commands: result.commands,
      ...(result.notes !== undefined ? { notes: result.notes } : {}),
      ...(result.results !== undefined ? { results: result.results } : {}),
      ...(result.review !== undefined ? { review: result.review } : {}),
    };
    const text = (run.lastMessage ?? run.text).trim();
    return {
      v: 1,
      taskId: run.subtaskId,
      sessionId: run.sessionId,
      createdAt: this.#now().toISOString(),
      outcome,
      summary: text ? redactSecrets(text.slice(-2000)) : `Worker turn ended (${outcome}).`,
      filesTouched: [],
      commits: run.commit ? [run.commit] : [],
      verification,
      openQuestions: [],
    };
  }

  /**
   * What the run's checkout has that its integrated commit (or, with none, its HEAD, when the
   * repo has that commit) does not (#261), leaving out the empty placeholders Claude Code's Linux sandbox makes for paths it
   * protects (#263), which the adapter removes when the session closes. `unknown`, with why, when
   * it cannot tell; throws `WorktreeRefusedError` for a checkout that failed the integrity checks.
   */
  async #uncommitted(run: Run): Promise<Uncommitted> {
    // Without an integrated commit, against the checkout's own HEAD, not its base: a HEAD moved
    // to a commit the repo already has (the same work done before) is no uncommitted change.
    const at = run.commit;
    if (!this.#o.integrator?.uncommitted) return { unknown: 'no integrator' };
    let changes: { path: string; untracked: boolean }[] | undefined;
    try {
      changes = await this.#o.integrator.uncommitted(run.workspace, at);
    } catch (err) {
      if (err instanceof WorktreeRefusedError) throw err;
      this.#errors.push(err);
      // Git's message can echo the Worker's paths: no control characters get through.
      const why = redactSecrets((err as Error).message).replace(CONTROL, ' ');
      return { unknown: why.slice(0, 200) };
    }
    if (changes === undefined) {
      return { unknown: 'no commit to compare with, or not a worktree of the repo' };
    }
    return {
      changes: changes.filter((c) => !(c.untracked && isSandboxPlaceholder(run, c.path))),
    };
  }

  /**
   * Commit the checkout's changes for a Worker that cannot run git (#260), onto the run's last
   * commit (or its HEAD), as `worker.integrated`. `waiting` when a change is protected config or
   * too big: the user is asked, and the answer goes to the same session. `failed` when git failed,
   * which fails the attempt as a failed integration does; throws `WorktreeRefusedError` for a
   * checkout that fails the integrity checks.
   */
  async #commitFor(
    run: Run,
    task: Task,
  ): Promise<'done' | 'waiting' | 'ended' | { failed: string }> {
    const integrator = this.#o.integrator;
    if (!integrator?.commitFor || !CANNOT_COMMIT.has(run.adapterId)) return 'done';
    let result: Awaited<ReturnType<NonNullable<Integrator['commitFor']>>>;
    try {
      result = await integrator.commitFor(run.subtaskId, run.workspace, {
        ...(run.commit !== undefined ? { parent: run.commit } : {}),
        message: commitMessage(task, run),
        skip: (c) => c.untracked && isSandboxPlaceholder(run, c.path),
      });
    } catch (err) {
      if (err instanceof WorktreeRefusedError) throw err;
      this.#errors.push(err);
      if (this.#runs.get(run.subtaskId) !== run || !this.#started) return 'ended';
      const why = redactSecrets((err as Error).message)
        .replace(CONTROL, ' ')
        .slice(0, 300);
      return { failed: `Tacet's commit of the Worker's changes failed: ${why}` };
    }
    if (this.#runs.get(run.subtaskId) !== run || !this.#started) return 'ended';
    if (result === undefined) return 'done';
    if ('refused' in result) {
      const r = result.refused;
      const what =
        r.why === 'protected'
          ? `changed agent, hook or tool config, which Tacet does not commit for a Worker: ${pathsNote(r.paths.map((path) => ({ path })))}`
          : `changed ${r.files} files (${r.bytes} bytes), more than Tacet commits for a Worker at once`;
      // Paths outside the checkout stay out: the checkout is named by its id.
      const next =
        r.why === 'protected'
          ? `The Worker cannot change those paths itself: revert them in checkout ${run.workspace.id}, then answer to go on, or cancel the task.`
          : 'Your answer goes to the Worker: say what it should do (split the work, say, or remove what should not be there).';
      this.#raise(
        run.subtaskId,
        `The Worker for ${run.subtaskId} ${what}. Nothing was committed. ${next}`,
        { urgency: 'high', category: 'blocked' },
      );
      return 'waiting';
    }
    run.commit = result.commit;
    this.#o.store.append(
      this.#env(
        run.subtaskId,
        'worker.integrated',
        { sessionId: run.sessionId, commit: result.commit, ref: result.ref, by: 'tacet' },
        run.sessionId,
      ),
    );
    return 'done';
  }

  /**
   * Integrate the run's commits (#119). False when the run had to end: its checkout failed the
   * integrity checks (the user is asked; nothing ran in it) or integration failed (a failed
   * attempt).
   */
  async #integrate(run: Run, opts: { bestEffort?: boolean } = {}): Promise<boolean> {
    const integrator = this.#o.integrator;
    if (!integrator) return true;
    try {
      const result = await integrator.integrate(run.subtaskId, run.workspace, run.baseCommit);
      if (result && this.#runs.get(run.subtaskId) === run && run.commit !== result.commit) {
        run.commit = result.commit;
        this.#o.store.append(
          this.#env(
            run.subtaskId,
            'worker.integrated',
            { sessionId: run.sessionId, ...result },
            run.sessionId,
          ),
        );
      }
      return true;
    } catch (err) {
      this.#errors.push(err);
      // Ended meanwhile (canceled, say): its end is recorded already.
      if (this.#runs.get(run.subtaskId) !== run) return false;
      if (err instanceof WorktreeRefusedError) {
        await this.#refused(run);
        return false;
      }
      if (opts.bestEffort) return true;
      this.#o.store.append(
        this.#env(
          run.subtaskId,
          'task.result',
          this.#summary(run, 'failed', {
            status: 'failed',
            commands: [],
            notes: `integrating the Worker's commits failed: ${redactSecrets((err as Error).message)}`,
          }),
        ),
      );
      await this.#end(run, 'failed', 'integration failed');
      this.#afterFailure(run.subtaskId);
      return false;
    }
  }

  /** The Worker's checkout failed its integrity checks: ask the user, end the run. */
  async #refused(run: Run): Promise<void> {
    // Ended meanwhile (canceled, say): nothing to ask about a run that no longer exists.
    if (this.#runs.get(run.subtaskId) !== run) return;
    // Paths stay out: escalations go up to the Conductor. The workspace is named by id.
    this.#raise(
      run.subtaskId,
      `The Worker's checkout ${run.workspace.id} for ${run.subtaskId} failed its integrity checks, so nothing was run in it. Inspect it; when you answer, the sub-task runs again in a fresh checkout.`,
      { urgency: 'high' },
    );
    await this.#end(run, 'canceled', 'checkout failed its integrity checks', {
      workspaceRefused: true,
    });
  }

  /**
   * Verify a finished turn (#19): with the process marker recorded first (a crash mid-run ends
   * what the commands started at the next start) and aborted if the session ends meanwhile.
   * Each command's result becomes a `worker.verification` event; the output never does.
   */
  async #verify(run: Run, task: Task, round: number): Promise<VerifyResult> {
    const commands = this.#o.config.verify ?? [];
    if (CODEX_ADAPTERS.has(run.adapterId) && !VERIFY_CODEX_WORKERS && commands.length > 0) {
      return { status: 'not_run', commands, notes: CODEX_NOT_VERIFIED };
    }
    const abort = new AbortController();
    run.verifyAbort = abort;
    const marker = newWorkerMarker();
    const key = `verify:${run.sessionId}`;
    this.#markers.set(key, marker);
    const verifyScope = orphanScope(run.workspace.path);
    if (verifyScope) this.#scopes.set(marker, verifyScope);
    this.#saveMarkers();
    let ranCommand = false;
    try {
      const result = await (this.#o.verifier ?? this.#defaultVerifier()).verify(
        task,
        run.workspace,
        {
          ...(run.commit !== undefined ? { commit: run.commit } : {}),
          // The sandbox's empty placeholders, left out of Tacet's commits (#260, #263).
          ignoreUntracked: (path) => isSandboxPlaceholder(run, path),
          signal: AbortSignal.any([abort.signal, this.#abort.signal]),
          marker,
          // What its sweep ended without a marker, or could not end, is recorded (#367).
          onLeftovers: (r) => {
            const about = { taskId: run.subtaskId, workspaceId: run.workspace.id };
            for (const o of r.orphans) {
              this.#problem(
                'workers',
                new UnmarkedProcessEnded(o.pid, o.command, 'a `verify` command'),
                about,
              );
            }
            if (r.left.length > 0) {
              this.#problem(
                'workers',
                new Error(
                  `processes a \`verify\` command started still running after SIGKILL: ${r.left.join(' ')}`,
                ),
                about,
              );
            }
          },
          onCommand: (r) => {
            ranCommand = true;
            this.#o.store.append(
              this.#env(
                run.subtaskId,
                'worker.verification',
                {
                  sessionId: run.sessionId,
                  round,
                  command: redactSecrets(r.command),
                  status: r.status,
                  ...(r.exitCode !== undefined ? { exitCode: r.exitCode } : {}),
                  ...(r.signal !== undefined ? { signal: r.signal } : {}),
                  durationMs: r.durationMs ?? 0,
                  ...(run.commit !== undefined ? { commit: run.commit } : {}),
                },
                run.sessionId,
              ),
            );
          },
        },
      );
      if (result.status === 'failed' && !ranCommand) {
        // Failed before any command (the checkout was not clean): still a round, so the fix
        // loop ends.
        this.#o.store.append(
          this.#env(
            run.subtaskId,
            'worker.verification',
            {
              sessionId: run.sessionId,
              round,
              command: CHECKOUT_CHECK,
              status: 'failed',
              durationMs: 0,
              ...(run.commit !== undefined ? { commit: run.commit } : {}),
            },
            run.sessionId,
          ),
        );
      }
      return result;
    } catch (err) {
      this.#errors.push(err);
      // The checkout failed its integrity checks: the caller handles it as integration does.
      if (err instanceof WorktreeRefusedError) throw err;
      // No message: it can name paths, which stay out of what goes up.
      return {
        status: 'failed',
        commands,
        notes: 'Verification could not run (see the Mini-conductor log).',
      };
    } finally {
      if (run.verifyAbort === abort) run.verifyAbort = undefined;
      if (this.#markers.get(key) === marker) {
        this.#markers.delete(key);
        this.#saveMarkers();
      }
    }
  }

  /**
   * Review a finished turn's integrated change (#19), when review is on: the reviewer's process
   * marker recorded first, aborted if the session ends. Undefined when there is nothing to
   * review: review off or no commit integrated (whatever the sub-task's kind: a commit is
   * reviewed). The verdict becomes a `worker.review` event (counts only) and its usage is
   * charged to the sub-task; a review that was stopped records only its usage, so it uses no
   * fix round.
   */
  async #review(run: Run, task: Task, round: number): Promise<ReviewResult | undefined> {
    const reviewer = this.#o.reviewer;
    if (!this.#o.config.review?.enabled || !reviewer || run.commit === undefined) return undefined;
    const tier = this.#o.config.tiers?.review;
    const commit = run.commit;
    const abort = new AbortController();
    run.verifyAbort = abort;
    const marker = newWorkerMarker();
    const key = `review:${run.sessionId}`;
    this.#markers.set(key, marker);
    this.#saveMarkers();
    const started = this.#now().getTime();
    const signal = AbortSignal.any([abort.signal, this.#abort.signal]);
    let result: ReviewResult;
    try {
      result = await reviewer.review(task, {
        commit,
        ...(run.baseCommit !== undefined ? { base: run.baseCommit } : {}),
        signal,
        marker,
      });
    } catch (err) {
      this.#errors.push(err);
      result = {
        status: 'error',
        adapter: tier?.adapter ?? 'unknown',
        findings: [],
        notes: 'the review could not run (see the Mini-conductor log)',
      };
    } finally {
      if (run.verifyAbort === abort) run.verifyAbort = undefined;
      // Whatever the reviewer's session left running goes with it.
      await endMarkedProcesses([marker]).catch(() => undefined);
      if (this.#markers.get(key) === marker) {
        this.#markers.delete(key);
        this.#saveMarkers();
      }
    }
    const usage = result.usage
      ? [
          this.#env(run.subtaskId, 'agent.usage', {
            t: 'usage',
            source: 'reported',
            ...result.usage,
          }),
        ]
      : [];
    if (signal.aborted) {
      // Stopped, not judged: the session ended or the Mini-conductor stopped. No round is used.
      if (usage.length > 0) this.#o.store.append(usage);
      return undefined;
    }
    const count = (sev: string) => result.findings.filter((f) => f.severity === sev).length;
    this.#o.store.append([
      this.#env(
        run.subtaskId,
        'worker.review',
        {
          sessionId: run.sessionId,
          ...(result.sessionId !== undefined ? { reviewerSessionId: result.sessionId } : {}),
          round,
          adapter: result.adapter,
          ...(result.model !== undefined ? { model: result.model } : {}),
          status: result.status,
          blockers: count('blocker'),
          majors: count('major'),
          minors: count('minor'),
          durationMs: Math.max(0, this.#now().getTime() - started),
          commit,
        },
        run.sessionId,
      ),
      ...usage,
    ]);
    return result;
  }

  /**
   * Verification rounds this attempt already had (each recorded its commands under one round):
   * those of every session started under the same attempt number, so a restart (which resumes
   * without counting as a failed attempt) does not buy fix rounds, while a retry after a failed
   * attempt starts afresh even in the same checkout.
   * A round a restart cut short (its commands `aborted`) counts too: the restart re-checks.
   */
  #verifyRounds(run: Run): number {
    const started = this.#o.store
      .query({ taskId: run.subtaskId, typePrefix: 'worker.started' })
      .map((e) => e.envelope.data as { sessionId?: string; attempt?: number });
    const attempt = started.find((d) => d.sessionId === run.sessionId)?.attempt;
    const sessions = new Set([run.sessionId]);
    for (const d of started) {
      if (d.sessionId && attempt !== undefined && d.attempt === attempt) sessions.add(d.sessionId);
    }
    const rounds = new Set<string>();
    // Commands and reviews alike: a repo without `verify` commands still has a cap on reviews.
    for (const e of this.#o.store.query({ taskId: run.subtaskId, typePrefix: 'worker' })) {
      if (e.envelope.type !== 'worker.verification' && e.envelope.type !== 'worker.review')
        continue;
      const d = e.envelope.data as { sessionId?: string; round?: number };
      if (d.sessionId && sessions.has(d.sessionId) && typeof d.round === 'number') {
        rounds.add(`${d.sessionId}:${d.round}`);
      }
    }
    return rounds.size;
  }

  /**
   * A failed verification goes back to the same session to fix, while fix rounds are left
   * (`workers.verify_fix_attempts`). False when it should fail the attempt instead.
   */
  async #sendFix(run: Run, verification: VerifyResult): Promise<boolean> {
    const allowed = this.#o.config.workers?.verify_fix_attempts ?? 2;
    // The round that just failed is recorded: rounds so far = fix rounds used + 1.
    if (!verification.feedback || this.#verifyRounds(run) > allowed) return false;
    const worker = this.#o.adapters[run.adapterId];
    if (!worker) return false;
    run.turnActive = true;
    run.settling = false;
    run.lastActivity = this.#now().getTime();
    run.nudgedAt = undefined;
    try {
      await worker.adapter.send(run.handle, { text: safePrompt([verification.feedback]) });
      return true;
    } catch (err) {
      run.turnActive = false;
      run.settling = true;
      this.#errors.push(err);
      return false;
    }
  }

  #defaultVerifier(): Verifier {
    const commands = this.#o.config.verify ?? [];
    return {
      // #19 runs the commands and a reviewer; until then nothing is claimed as verified.
      // Without a verifier (the entry point passes a `CommandVerifier`), nothing is claimed.
      verify: async () => ({ status: commands.length > 0 ? 'not_run' : 'passed', commands }),
    };
  }

  /** Feedback for a retry: the last failed result's summary. */
  #lastFeedback(subtaskId: string): string | undefined {
    const last = this.#o.store
      .query({ taskId: subtaskId, typePrefix: 'task.result' })
      .map((e) => e.envelope.data as SummaryPacket)
      .at(-1);
    if (!last || last.outcome === 'completed') return undefined;
    const notes = last.verification.status === 'failed' ? last.verification.notes : undefined;
    // Why the last attempt failed verification, so a fresh session does not repeat it (#19).
    return notes
      ? `${last.summary.slice(0, 1000)}\n\nVerification of that attempt: ${notes.slice(0, 2000)}`
      : last.summary.slice(0, 1000);
  }

  /** After a failed run: retry (a restart does not count) or fail the sub-task for good. */
  #afterFailure(subtaskId: string): void {
    if (this.#ended(subtaskId)) return;
    const failed = [...this.#state().sessions.values()].filter(
      (s) => s.taskId === subtaskId && s.ended !== undefined && COUNTED.has(s.ended),
    ).length;
    const max = this.#o.config.workers?.max_attempts ?? 3;
    if (failed >= max) {
      this.#o.store.append(
        this.#env(subtaskId, 'task.status', {
          state: 'failed',
          message: `failed after ${failed} attempts`,
        }),
      );
    }
    this.#kick();
  }

  async #end(
    run: Run,
    reason: 'finished' | 'failed' | 'restart' | 'stuck' | 'canceled' | 'handoff' | 'budget',
    message?: string,
    extra: { workspaceRefused?: boolean } = {},
  ): Promise<void> {
    if (this.#runs.get(run.subtaskId) !== run) return;
    // A verification still running for it stops (its result is not used).
    run.verifyAbort?.abort();
    // Until it is closed and discarded below, the landed sweep must not take its checkout.
    this.#closing.add(run.workspace.id);
    try {
      await this.#endRun(run, reason, message, extra);
    } finally {
      this.#closing.delete(run.workspace.id);
    }
  }

  async #endRun(
    run: Run,
    reason: 'finished' | 'failed' | 'restart' | 'stuck' | 'canceled' | 'handoff' | 'budget',
    message: string | undefined,
    extra: { workspaceRefused?: boolean },
  ): Promise<void> {
    this.#runs.delete(run.subtaskId);
    run.gone.abort();
    run.revoke();
    this.#o.store.append(
      this.#env(
        run.subtaskId,
        'worker.ended',
        { sessionId: run.sessionId, reason, ...(message ? { message } : {}), ...extra },
        run.sessionId,
      ),
    );
    await this.#o.adapters[run.adapterId]?.adapter
      .close(run.handle)
      .catch((err: unknown) => this.#errors.push(err));
    // Closed by its adapter: nothing of it is left to end after a crash.
    if (this.#markers.delete(run.sessionId)) this.#saveMarkers();
    // Only a session stopped for a restart is ever resumed (#153).
    const vendor =
      run.handle.vendorSessionId ?? this.#state().sessions.get(run.sessionId)?.vendorSessionId;
    // A budget stop is resumed once the cap is raised, like a restart (#35).
    if (reason !== 'restart' && reason !== 'budget' && vendor) {
      await this.#discard(run.adapterId, vendor, run.workspace.path);
    }
  }

  /** Let the adapter drop what it keeps to resume a session that never will be. Best effort. */
  async #discard(adapterId: string, vendorSessionId: string, cwd: string): Promise<void> {
    const adapter = this.#o.adapters[adapterId]?.adapter;
    if (!adapter?.discard) return;
    await adapter.discard(vendorSessionId, cwd).catch((err: unknown) => this.#errors.push(err));
  }

  // ---- Worker processes (#127) -----------------------------------------------------------

  get #processFile(): string {
    return this.#o.processFile ?? `${this.#o.lockPath}.workers`;
  }

  #saveMarkers(): void {
    const live = new Set(this.#markers.values());
    for (const m of this.#scopes.keys()) if (!live.has(m)) this.#scopes.delete(m);
    const file = this.#processFile;
    // The markers first: a crash between the two leaves at worst a marker without its scope.
    writeAtomic(file, `${JSON.stringify([...live])}\n`, this.#errors);
    writeAtomic(
      `${file}.scopes`,
      `${JSON.stringify(Object.fromEntries(this.#scopes))}\n`,
      this.#errors,
    );
  }

  /**
   * Remove the empty placeholders Claude Code's sandbox left in the checkouts of sessions that
   * never closed (a crash), which their adapter removes only at a close (#263). Only for those
   * adapters, after the sessions' processes are ended, and never a path the checkout's base
   * commit or its HEAD has (none at all when its HEAD cannot be told): what is removed is each `CHECKOUT_RESIDUE` entry (placeholders and mount points, #391) that is still an empty file
   * or directory (`removeSandboxPlaceholders`), as the adapter's close would have.
   */
  async #removeCrashPlaceholders(): Promise<void> {
    const integrator = this.#o.integrator;
    if (!integrator) return;
    await clearCrashPlaceholders(
      this.#state().sessions.values(),
      { workspaces: this.#o.workspaces, integrator },
      // Recorded (#285); the session is recorded as ended next, so this is not tried again.
      (err, s) =>
        this.#problem('reconcile', err, {
          taskId: s.taskId,
          ...(s.workspaceId ? { workspaceId: s.workspaceId } : {}),
        }),
    );
  }

  /**
   * End the processes of Worker sessions a predecessor recorded and never closed: every process
   * whose environment carries one of their markers, the vendor's tools included.
   */
  async #endStaleWorkers(): Promise<void> {
    for (const err of await endStaleWorkerProcesses(this.#processFile, this.#o.orphanProbe)) {
      // What was ended without a marker, and what outlived SIGKILL, is recorded for the user
      // (#367); anything else (an unreadable file) is kept, as before.
      if (err instanceof StaleWorkersLeftError || err instanceof UnmarkedProcessEnded) {
        this.#problem('workers', err);
      } else {
        this.#errors.push(err);
      }
    }
    this.#markers.clear();
    this.#saveMarkers();
  }

  // ---- escalation answers ----------------------------------------------------------------

  /** Answered escalations of a sub-task that its Worker has not been sent yet. */
  #undelivered(subtaskId: string): EscalationRecord[] {
    // Budget questions (#35) are the Mini-conductor's own: their answers are read by it, never
    // sent to a Worker, whatever order the tick runs in.
    return [...this.#state().escalations.values()].filter(
      (x) =>
        x.taskId === subtaskId &&
        x.resolved &&
        !x.delivered &&
        !x.contextRef?.startsWith('tacet:budget:'),
    );
  }

  /**
   * Send answered escalations to the sub-task's Worker as its next message, between turns only,
   * and record each as delivered once the message is sent.
   */
  async #deliverAnswers(run: Run): Promise<void> {
    if (run.turnActive || run.settling || this.#runs.get(run.subtaskId) !== run) return;
    const answers = this.#undelivered(run.subtaskId);
    if (answers.length === 0) return;
    const worker = this.#o.adapters[run.adapterId];
    if (!worker) return;
    run.turnActive = true;
    // A new turn starts now: the hours spent waiting on the answer are not silence.
    run.lastActivity = this.#now().getTime();
    run.nudgedAt = undefined;
    try {
      await worker.adapter.send(run.handle, {
        text: safePrompt(answers.map((x) => answerText(x, run.mcp))),
      });
    } catch (err) {
      run.turnActive = false;
      this.#errors.push(err);
      return;
    }
    this.#markDelivered(run, answers);
  }

  #markDelivered(run: Run, answers: EscalationRecord[]): void {
    if (answers.length === 0) return;
    const waiting = this.#state().tasks[run.subtaskId]?.state === 'input_required';
    this.#o.store.append([
      ...answers.map((x) =>
        this.#env(
          run.subtaskId,
          'escalation.delivered',
          { escalationId: x.id, sessionId: run.sessionId },
          run.sessionId,
        ),
      ),
      ...(waiting ? [this.#env(run.subtaskId, 'task.status', { state: 'working' })] : []),
    ]);
  }

  // ---- event log -------------------------------------------------------------------------

  /** The current reading of the log, rebuilt only when it has grown. */
  #state(): View {
    this.#view = readView(this.#o.store, this.#view, this.#pricing);
    return this.#view;
  }

  /**
   * A failure of the Mini-conductor's own upkeep (#254): recorded as `maintenance.problem` once
   * per distinct problem in this process (so a sweep does not repeat it every 10 minutes), with
   * directories replaced and secrets redacted, and kept in `errors`.
   */
  #problem(
    op: MaintenanceOp,
    err: unknown,
    about: { taskId?: string; workspaceId?: string; gen?: number } = {},
  ): void {
    // A sweep the stop cut short: what failed is the stop's doing, not a problem.
    if (about.gen !== undefined && !this.#live(about.gen)) return;
    let message = err instanceof Error ? err.message : String(err);
    for (const [dir, label] of this.#o.redactPaths ?? []) {
      // Never `/` (a service account's home): every path would be rewritten.
      if (dir.length > 1) message = message.split(dir).join(label);
    }
    message = redactSecrets(message).trim().slice(0, 2000) || 'unknown error';
    // Random names (a lock file's UUID) would make each attempt look new: not for the key.
    const same = message.replace(
      /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      '<id>',
    );
    const key = JSON.stringify([op, about.taskId, about.workspaceId, same]);
    if (this.#problems.has(key)) return;
    // Bounded: past it, a problem may be recorded again, never lost.
    if (this.#problems.size >= 500) this.#problems.clear();
    this.#problems.add(key);
    this.#errors.push(err);
    const now = this.#now();
    try {
      this.#o.store.append({
        v: 1,
        id: newUlid(now.getTime()),
        ts: now.toISOString(),
        source: { kind: 'mini', id: this.#o.miniId ?? 'mini' },
        ...(this.#o.repo !== undefined ? { repo: this.#o.repo } : {}),
        ...(about.taskId !== undefined ? { taskId: about.taskId } : {}),
        type: 'maintenance.problem',
        data: {
          op,
          message,
          ...(about.workspaceId !== undefined ? { workspaceId: about.workspaceId } : {}),
        } satisfies MaintenanceProblem,
      } as EventEnvelope);
    } catch {
      // The log itself failing is in `errors` already.
    }
  }

  #env(taskId: string, type: string, data: unknown, sessionId?: string): EventEnvelope {
    return envelope(this.#o, this.#now(), taskId, type, data, sessionId);
  }

  #now(): Date {
    return this.#o.now?.() ?? new Date();
  }

  // ---- single instance -------------------------------------------------------------------

  #lock(): void {
    takeMiniLock(this.#o.lockPath);
  }

  #unlock(): void {
    releaseMiniLock(this.#o.lockPath);
  }
}

/** An event of this Mini-conductor. */
function envelope(
  o: { miniId?: string; repo?: string },
  now: Date,
  taskId: string,
  type: string,
  data: unknown,
  sessionId?: string,
): EventEnvelope {
  return {
    v: 1,
    id: newUlid(now.getTime()),
    ts: now.toISOString(),
    source: { kind: 'mini', id: o.miniId ?? 'mini' },
    ...(o.repo !== undefined ? { repo: o.repo } : {}),
    taskId,
    ...(sessionId !== undefined ? { sessionId } : {}),
    type,
    data,
  } as EventEnvelope;
}

const CANCELED_MESSAGE = 'canceled by the user';

/** Why `taskId` cannot be canceled, or undefined when it can. */
function cancelProblem(v: View, taskId: string): string | undefined {
  const t = Object.hasOwn(v.tasks, taskId) ? v.tasks[taskId] : undefined;
  if (!t) return `unknown task ${taskId}`;
  if (t.task.parentId !== undefined || taskId.includes('/')) {
    return `${taskId} is a sub-task: cancel its task ${t.task.parentId ?? taskId.split('/')[0]}`;
  }
  if (TERMINAL.has(t.state)) return `task ${taskId} has already ended (${t.state})`;
  return undefined;
}

type MakeEnvelope = (
  taskId: string,
  type: string,
  data: unknown,
  sessionId?: string,
) => EventEnvelope;

/**
 * An open escalation withdrawn because its task was canceled (#362): resolved with
 * `source: canceled`, and delivered, so no Worker or budget check reads it as an answer.
 */
function withdrawEvents(x: EscalationRecord, env: MakeEnvelope): EventEnvelope[] {
  return [
    env(x.taskId, 'escalation.resolved', {
      escalationId: x.id,
      answer: WITHDRAWN_ANSWER,
      source: 'canceled',
    }),
    env(x.taskId, 'escalation.delivered', { escalationId: x.id }),
  ];
}

const WITHDRAWN_ANSWER = 'no longer needed: the task was canceled';

/**
 * The events that cancel `taskId`: `worker.ended` (`canceled`) for each of its sessions with no
 * end recorded, except `open` ones the caller ends itself; every escalation still open on the task
 * or a sub-task resolved as withdrawn (`source: canceled`, and delivered, so no Worker or budget
 * check reads it as an answer; #362); then `task.status canceled` for each unfinished sub-task and
 * the task last.
 */
function cancelEvents(
  v: View,
  taskId: string,
  env: MakeEnvelope,
  opts: { open?: ReadonlySet<string> } = {},
): { events: EventEnvelope[]; canceled: string[] } {
  const ours = (id: string) => isOwnTask(id, taskId);
  const events: EventEnvelope[] = [];
  for (const s of v.sessions.values()) {
    if (s.ended === undefined && ours(s.taskId) && !opts.open?.has(s.sessionId)) {
      events.push(
        env(
          s.taskId,
          'worker.ended',
          { sessionId: s.sessionId, reason: 'canceled', message: CANCELED_MESSAGE },
          s.sessionId,
        ),
      );
    }
  }
  for (const x of v.escalations.values()) {
    if (!x.resolved && ours(x.taskId)) events.push(...withdrawEvents(x, env));
  }
  const subs = Object.values(v.tasks)
    .filter((t) => t.task.id !== taskId && ours(t.task.id) && !TERMINAL.has(t.state))
    .map((t) => t.task.id)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const canceled = [...subs, taskId];
  for (const id of canceled) {
    events.push(env(id, 'task.status', { state: 'canceled', message: CANCELED_MESSAGE }));
  }
  return { events, canceled };
}

export interface CancelStoppedOptions {
  store: EventStore;
  /**
   * The checkouts and git integration, to clear the sandbox placeholders a crashed Claude session
   * of the task left in its checkout before its end is recorded (#304): after that, nothing would
   * clear them. Without it, they stay until the checkout is removed.
   */
  placeholders?: PlaceholderPorts;
  /** The repo's Mini-conductor lock: taken for the change, so no Mini-conductor runs meanwhile. */
  lockPath: string;
  /** Default `<lockPath>.workers`, as for `MiniConductor`. */
  processFile?: string;
  repo?: string;
  miniId?: string;
  now?: () => Date;
  /** @internal Tests only: how the sweep looks for unmarked orphans (#367). */
  orphanProbe?: OrphanProbe;
}

/** `id` is `taskId` or one of its sub-tasks (`taskId/...`): never `taskId10`. */
function isOwnTask(id: string, taskId: string): boolean {
  return id === taskId || id.startsWith(`${taskId}/`);
}

/** What clearing a crashed Claude session's sandbox placeholders needs (#263, #304). */
export interface PlaceholderPorts {
  workspaces: Pick<Workspaces, 'get'>;
  integrator: Pick<Integrator, 'tracked'>;
  /**
   * @internal Tests only: which paths a live process holds as mount points (#391). Default: the
   * live mount tables, read once for each checkout. Tests not about mount detection pass one that
   * finds none, so another process of the user's exiting meanwhile can't make it unknown (#403).
   */
  mountCheck?: () => MountCheck;
}

/**
 * Remove the empty placeholders Claude Code's sandbox left in the checkouts of `sessions` that
 * never closed (no `worker.ended`: a crash), which their adapter removes only at a close (#263).
 * Only for those adapters, and never a path the checkout's base commit or its HEAD has (none at
 * all when that cannot be told): each `CHECKOUT_RESIDUE` entry (placeholders and the mount points a
 * session that died mid-command leaves, #391) still an empty file or
 * directory goes (`removeSandboxPlaceholders`), as the adapter's close would have. The caller
 * must have ended the sessions' processes. A failure is passed to `onError`, per session.
 */
async function clearCrashPlaceholders(
  sessions: Iterable<SessionRecord>,
  ports: PlaceholderPorts,
  onError: (err: unknown, session: SessionRecord) => void,
): Promise<void> {
  const tracked = ports.integrator.tracked?.bind(ports.integrator);
  if (!tracked) return;
  for (const s of sessions) {
    if (s.ended !== undefined || !s.adapter || !CLAUDE_SANDBOXED.has(s.adapter)) continue;
    // Without a base, what the checkout had to begin with is unknown: nothing is removed.
    if (!s.workspaceId || s.baseCommit === undefined) continue;
    try {
      const ws = await ports.workspaces.get(s.workspaceId);
      if (!ws) continue;
      const keep = await tracked(ws, s.baseCommit, CHECKOUT_RESIDUE);
      if (keep) removeSandboxPlaceholders(ws.path, keep, undefined, ports.mountCheck?.());
    } catch (err) {
      onError(err, s);
    }
  }
}

/**
 * Cancel a task while no Mini-conductor runs for the repo (`tacet cancel`, #202): takes the
 * repo's lock (throws if a live Mini-conductor holds it), ends Worker processes a crashed one
 * left running, records the cancellation as `MiniConductor.cancel` does, and releases the lock.
 * Returns the ids canceled and any problems met ending stale processes.
 */
export async function cancelStopped(
  taskId: string,
  o: CancelStoppedOptions,
): Promise<{ canceled: string[]; errors: unknown[] }> {
  takeMiniLock(o.lockPath);
  try {
    const problem = cancelProblem(readView(o.store), taskId);
    if (problem) throw new Error(problem);
    const file = o.processFile ?? `${o.lockPath}.workers`;
    const errors = await endStaleWorkerProcesses(file, o.orphanProbe);
    // What was ended without a marker, and what outlived SIGKILL, goes to the log as the start-up
    // sweep records it (#367), besides the note `tacet cancel` prints.
    const now = o.now?.() ?? new Date();
    const problems = errors.filter(
      (e): e is Error => e instanceof UnmarkedProcessEnded || e instanceof StaleWorkersLeftError,
    );
    if (problems.length > 0) {
      o.store.append(
        problems.map(
          (e) =>
            ({
              v: 1,
              id: newUlid(now.getTime()),
              ts: now.toISOString(),
              source: { kind: 'mini', id: o.miniId ?? 'mini' },
              ...(o.repo !== undefined ? { repo: o.repo } : {}),
              type: 'maintenance.problem',
              data: {
                op: 'workers',
                message: redactSecrets(e.message).slice(0, 2000),
              } satisfies MaintenanceProblem,
            }) as EventEnvelope,
        ),
      );
    }
    // As `#saveMarkers` writes them: a crash mid-write never leaves a half-written file.
    writeAtomic(file, '[]\n', errors);
    writeAtomic(`${file}.scopes`, '{}\n', errors);
    if (o.placeholders && errors.some((e) => e instanceof StaleWorkersLeftError)) {
      // A sandbox still running may be using them: left for the next start, after its end.
      errors.push(
        new Error('sandbox placeholders not cleared: Worker processes are still running'),
      );
    } else if (o.placeholders) {
      // The processes are ended; the sessions about to be recorded as canceled are the task's own
      // (as `cancelEvents` picks them). A checkout not in the log's registry (an unmigrated
      // pre-#126 one) is not found, so nothing of it is touched.
      await clearCrashPlaceholders(
        [...readView(o.store).sessions.values()].filter((s) => isOwnTask(s.taskId, taskId)),
        o.placeholders,
        (err, s) =>
          errors.push(
            new Error(
              `could not clear the sandbox placeholders of checkout ${s.workspaceId ?? '?'} (${s.taskId}): ${err instanceof Error ? err.message : String(err)}`,
              { cause: err },
            ),
          ),
      );
    }
    const env: MakeEnvelope = (t, type, data, sessionId) =>
      envelope(o, o.now?.() ?? new Date(), t, type, data, sessionId);
    const { events, canceled } = cancelEvents(readView(o.store), taskId, env);
    o.store.append(events);
    return { canceled, errors };
  } finally {
    releaseMiniLock(o.lockPath);
  }
}

export interface ForgetUnpricedOptions {
  store: EventStore;
  /** The repo's Mini-conductor lock: taken for the change, so no Mini-conductor runs meanwhile. */
  lockPath: string;
  repo?: string;
  miniId?: string;
  now?: () => Date;
}

/**
 * Withdraw the user's answer about a model with no known cost (`tacet budget forget`, #361, owner
 * decision 2026-11-18): a refusal or an allowance. Only while no Mini-conductor runs: it takes the
 * repo's lock (throws if a live one holds it) and writes `budget.unpriced` with `withdrawn`, which
 * the ledger folds into no record, so the next task that needs the model asks again. Throws, and
 * writes nothing, while a question about the model is open or when no answer is recorded.
 */
export function forgetUnpriced(
  model: string,
  o: ForgetUnpricedOptions,
): { forgotten: 'allowed' | 'refused' } {
  takeMiniLock(o.lockPath);
  try {
    const v = readView(o.store);
    // A model id the user typed: never a key of Object's prototype.
    const rec = Object.hasOwn(v.ledger.unpriced, model) ? v.ledger.unpriced[model] : undefined;
    if (rec?.allowed === undefined) {
      const x = rec?.escalationId ? v.escalations.get(rec.escalationId) : undefined;
      const state = x ? v.tasks[x.taskId]?.state : undefined;
      if (x?.resolved && !x.delivered) {
        throw new Error(
          `${model} was answered (escalation ${x.id}) and the answer is recorded when a run next starts: forget it after that`,
        );
      }
      if (x && !x.resolved && (!state || !TERMINAL.has(state))) {
        throw new Error(
          `a question about ${model} is open (escalation ${x.id}): answer it with tacet run --resume --answer ${x.id}=<text>`,
        );
      }
      throw new Error(`no answer about ${model} is recorded: nothing to forget`);
    }
    const now = o.now?.() ?? new Date();
    // Not about a task: the answer holds for the repo, so the envelope names none.
    o.store.append({
      v: 1,
      id: newUlid(now.getTime()),
      ts: now.toISOString(),
      source: { kind: 'mini', id: o.miniId ?? 'mini' },
      ...(o.repo !== undefined ? { repo: o.repo } : {}),
      type: 'budget.unpriced',
      data: { model, withdrawn: true } satisfies BudgetUnpriced,
    } as EventEnvelope);
    return { forgotten: rec.allowed ? 'allowed' : 'refused' };
  } finally {
    releaseMiniLock(o.lockPath);
  }
}

/**
 * Run `fn` while holding the repo's Mini-conductor lock as `tacet run` takes it (a live holder is
 * refused, a stale lock is taken over), after ending the Worker processes a crashed Mini-conductor
 * left running (#127), as `cancelStopped` does. For maintenance that must not race a run, such as
 * `tacet uninstall --purge` (#211). Throws when a run holds the lock; returns `fn`'s result and the
 * problems met ending stale Workers.
 */
export async function withStoppedMini<T>(
  lockPath: string,
  fn: () => Promise<T>,
  processFile = `${lockPath}.workers`,
): Promise<{ result: T; errors: unknown[] }> {
  takeMiniLock(lockPath);
  try {
    const errors = existsSync(processFile) ? await endStaleWorkerProcesses(processFile) : [];
    return { result: await fn(), errors };
  } finally {
    releaseMiniLock(lockPath);
  }
}

/** One reading of the log, rebuilt only when it has grown since `prev`. */
/**
 * The cost ledger, folded on from the last view's (the ledger is a pure fold, so folding only the
 * new events gives the same result as a replay of the whole log, at a fraction of the cost).
 */
function foldLedger(
  store: EventStore,
  pricing: PricingTable,
  prev: View | undefined,
): { ledger: CostLedger; ledgerSeq: number } {
  const projection = costLedgerProjection(pricing);
  let ledger = prev?.ledger ?? projection.initial();
  let ledgerSeq = prev?.ledgerSeq ?? 0;
  for (const e of store.query(prev ? { afterSeq: ledgerSeq } : {})) {
    ledger = projection.apply(ledger, e.envelope);
    ledgerSeq = e.seq;
  }
  return { ledger, ledgerSeq };
}

function readView(store: EventStore, prev?: View, pricing: PricingTable = BUILTIN_PRICES): View {
  const count = store.count();
  if (prev && prev.count === count) return prev;
  const tasks = store.replay(tasksProjection).tasks;
  const sessions = new Map<string, SessionRecord>();
  const kinds = new Map<string, string>();
  const indivisible = new Set<string>();
  const escalations = new Map<string, EscalationRecord>();
  const decisions = new Map<string, string>();
  const progress = new Map<string, string>();
  const progressAt = new Map<string, number>();
  const pendingHandoffs = new Map<
    string,
    { handoffId: string; sessionId: string; packet?: HandoffPacket }
  >();
  const handoffCount = new Map<string, number>();
  for (const { envelope: e } of store.query({})) {
    const d = (e.data ?? {}) as Record<string, unknown>;
    const str = (k: string) => (typeof d[k] === 'string' ? (d[k] as string) : undefined);
    if (e.type === 'worker.progress') {
      // Written by the MCP backend: the session is on the envelope, the report is the data.
      const summary = str('summary');
      if (summary && e.taskId) progress.set(e.taskId, summary);
      if (e.sessionId) {
        progressAt.set(e.sessionId, Date.parse(e.ts));
        const s = sessions.get(e.sessionId);
        if (s) s.activeAt = Math.max(s.activeAt ?? 0, Date.parse(e.ts) || 0);
      }
    } else if (e.type.startsWith('worker.')) {
      const id = str('sessionId');
      if (!id || !e.taskId) continue;
      if (e.type === 'worker.started') {
        const adapter = str('adapter');
        const workspaceId = str('workspaceId');
        const baseCommit = str('baseCommit');
        const baseBranch = str('baseBranch');
        sessions.set(id, {
          sessionId: id,
          taskId: e.taskId,
          ...(adapter ? { adapter } : {}),
          ...(workspaceId ? { workspaceId } : {}),
          ...(baseCommit ? { baseCommit } : {}),
          ...(baseBranch ? { baseBranch } : {}),
          activeAt: Date.parse(e.ts) || 0,
        });
      } else {
        const s = sessions.get(id);
        if (!s) continue;
        s.activeAt = Math.max(s.activeAt ?? 0, Date.parse(e.ts) || 0);
        const vendor = str('vendorSessionId');
        if (e.type === 'worker.vendor_session' && vendor) s.vendorSessionId = vendor;
        else if (e.type === 'worker.ended') {
          s.ended = str('reason') ?? 'failed';
          if (d.workspaceRefused === true) s.refused = true;
        }
      }
    } else if (e.type === 'task.planned') {
      const plan = TaskPlan.safeParse(e.data);
      if (plan.success) {
        for (const s of plan.data.subtasks) {
          kinds.set(s.id, s.kind);
          // Each plan is the full current one, so a replan can also clear the mark.
          if (s.indivisible) indivisible.add(s.id);
          else indivisible.delete(s.id);
        }
      }
    } else if (e.type === 'escalation.raised') {
      const id = str('id');
      if (id && e.taskId) {
        escalations.set(id, {
          id,
          taskId: e.taskId,
          ...(e.sessionId ? { sessionId: e.sessionId } : {}),
          ...(str('contextRef') ? { contextRef: str('contextRef') } : {}),
          resolved: false,
          delivered: false,
        });
      }
    } else if (e.type === 'escalation.resolved') {
      const x = escalations.get(str('escalationId') ?? '');
      if (x) {
        x.resolved = true;
        const answer = str('answer');
        const decisionId = str('decisionId');
        if (answer !== undefined) x.answer = answer;
        if (decisionId !== undefined) x.decisionId = decisionId;
      }
    } else if (e.type === 'escalation.delivered') {
      const x = escalations.get(str('escalationId') ?? '');
      if (x) x.delivered = true;
    } else if (e.type === 'handoff.requested') {
      // Written by the MCP backend: the session is on the envelope (#129).
      const handoffId = str('handoffId');
      if (handoffId && e.taskId && e.sessionId) {
        const packet = HandoffPacket.safeParse((d as { packet?: unknown }).packet);
        pendingHandoffs.set(e.taskId, {
          handoffId,
          sessionId: e.sessionId,
          ...(packet.success ? { packet: packet.data } : {}),
        });
        handoffCount.set(e.taskId, (handoffCount.get(e.taskId) ?? 0) + 1);
      }
    } else if (e.type === 'handoff.accepted') {
      if (e.taskId && pendingHandoffs.get(e.taskId)?.handoffId === str('handoffId')) {
        pendingHandoffs.delete(e.taskId);
      }
    } else if (e.type === 'decision.recorded') {
      const dec = d as Partial<Decision>;
      if (typeof dec.id === 'string' && typeof dec.decision === 'string') {
        decisions.set(dec.id, dec.decision);
      }
    }
  }
  // An answer given as a recorded decision (ADR-003 §4 DecisionExt) carries its text there.
  for (const x of escalations.values()) {
    if (x.answer === undefined && x.decisionId) {
      const text = decisions.get(x.decisionId);
      if (text !== undefined) x.answer = text;
    }
  }
  return {
    count,
    tasks,
    sessions,
    kinds,
    indivisible,
    escalations,
    decisions,
    progress,
    progressAt,
    pendingHandoffs,
    handoffCount,
    ...foldLedger(store, pricing, prev),
  };
}

/** The Mini-conductor lock's refusals: the CLI and tests match on these words. */
const MINI_LOCK_TEXT: ProcessLockText = {
  heldHere: 'a Mini-conductor in this process is already running for this repo',
  heldBy: (pid) => `another Mini-conductor (pid ${pid}) is running for this repo`,
  failed: 'could not take the Mini-conductor lock',
};

/** Take the repo's single-instance Mini-conductor lock, or throw when a live one holds it. */
function takeMiniLock(path: string): void {
  takeProcessLock(path, MINI_LOCK_TEXT);
}

/** Release a lock this process took with `takeMiniLock`. */
function releaseMiniLock(path: string): void {
  releaseProcessLock(path);
}

/**
 * Where a Worker session or `verify` command runs, for finding on macOS what it leaves running
 * without a readable marker (#367): `dir` by its real path, only when it is a linked git worktree
 * (`.git` a `gitdir:` file, as every Worker checkout is) and neither the root, HOME, the temp dir
 * nor a directory holding one of them. Undefined otherwise, or when it cannot be resolved: then
 * only marked processes and their trees are ended.
 */
function orphanScope(path: string, since = Date.now()): OrphanScope | undefined {
  let dir: string;
  try {
    if (!isAbsolute(path)) return undefined;
    dir = realpathSync(path);
    if (!readFileSync(join(dir, '.git'), 'utf8').startsWith('gitdir:')) return undefined;
  } catch {
    return undefined;
  }
  for (const shared of ['/', homedir(), tmpdir()]) {
    let at: string;
    try {
      at = realpathSync(shared);
    } catch {
      continue;
    }
    const rel = relative(dir, at);
    if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) return undefined;
  }
  return { since, dir };
}

/** Write `file` whole or not at all (a temp file renamed over it), mode 0600; failures to `errors`. */
function writeAtomic(file: string, text: string, errors: unknown[]): void {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    errors.push(err);
  }
}

/** Worker processes a crashed Mini-conductor left that SIGKILL did not end (#127). */
class StaleWorkersLeftError extends Error {
  override name = 'StaleWorkersLeftError';
  constructor(readonly pids: readonly number[]) {
    super(`Worker processes still running after SIGKILL: ${pids.join(' ')}`);
  }
}

/**
 * A process ended that showed no marker (#367): on macOS, an orphan of a crashed Worker session
 * or `verify` command, taken by its working directory and start time. Reported, never silent.
 */
export class UnmarkedProcessEnded extends Error {
  override name = 'UnmarkedProcessEnded';
  constructor(
    readonly pid: number,
    command: string,
    what: string,
  ) {
    super(
      `ended pid ${pid} (${redactSecrets(command).slice(0, 200)}), which ${what} left running in its checkout; its environment could not be read to check its marker, so it was taken by its directory and start time (#367)`,
    );
  }
}

/**
 * End every process whose environment carries a marker in `file` (#127). The caller then records
 * that none is left. Returns the problems met, for the caller to report.
 */
async function endStaleWorkerProcesses(file: string, probe?: OrphanProbe): Promise<unknown[]> {
  const errors: unknown[] = [];
  // Temp files of a write a crash interrupted.
  try {
    const dir = dirname(file);
    const prefix = `${basename(file)}.`;
    for (const name of readdirSync(dir)) {
      if (name.startsWith(prefix) && name.endsWith('.tmp'))
        rmSync(join(dir, name), { force: true });
    }
  } catch {
    // No directory yet.
  }
  let markers: string[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    markers = (Array.isArray(parsed) ? parsed : []).filter(isWorkerMarker);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') errors.push(err);
  }
  // Where and since when the recorded markers' sessions ran (#367); none before that was written.
  // Only a scope that is still a Worker checkout as it was recorded: until the sandbox denies the
  // state directory (#53) a Worker could write this file, and must not point it at HOME.
  const scopes: OrphanScope[] = [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(`${file}.scopes`, 'utf8'));
    for (const m of markers) {
      const e = (parsed as Record<string, { dir?: unknown; since?: unknown }> | null)?.[m];
      if (typeof e?.dir === 'string' && typeof e.since === 'number' && Number.isFinite(e.since)) {
        const again = orphanScope(e.dir, e.since);
        if (again && again.dir === e.dir) scopes.push(again);
      }
    }
  } catch {
    // No scopes: only marked processes and their trees are ended.
  }
  if (markers.length > 0) {
    const { left, orphans } = await endMarkedProcesses(markers, {
      orphans: scopes,
      ...(probe ? { probe } : {}),
    });
    for (const o of orphans ?? []) {
      errors.push(new UnmarkedProcessEnded(o.pid, o.command, 'a crashed Worker session'));
    }
    if (left.length > 0) {
      errors.push(new StaleWorkersLeftError(left));
    }
  }
  return errors;
}

/** The part an adapter's `ProfileRefusedError` names; matched by name, as across package copies. */
function refusedField(err: unknown): ProfileField | undefined {
  if (!(err instanceof Error) || err.name !== 'ProfileRefusedError') return undefined;
  const field = (err as { field?: unknown }).field;
  return field === 'model' || field === 'effort' || field === 'contextWindow' ? field : undefined;
}

/** What the Mini-conductor asks when a hard cap is spent (#35). */
function budgetQuestion(over: Omit<BudgetExceeded, 'escalationId'>): string {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const unpriced = over.unpricedTokens
    ? ` (plus ${over.unpricedTokens} tokens on models with no known price, not counted)`
    : '';
  const raise = `Answer with only the new cap in dollars, above ${usd(over.spentUsd)}, for example ${usd(Math.ceil(over.spentUsd * 2) || 1)}`;
  if (over.scope === 'task') {
    return `Task ${over.key} has spent ${usd(over.spentUsd)} of its ${usd(over.capUsd)} budget${unpriced}. Its Workers are stopped and none start until you raise the cap. ${raise}; or cancel the task with tacet cancel.`;
  }
  const what =
    over.scope === 'day'
      ? `Today (${over.key}, UTC) this repo has spent ${usd(over.spentUsd)} of its ${usd(over.capUsd)} daily budget`
      : `This month (${over.key}, UTC) ${usd(over.spentUsd)} of the ${usd(over.capUsd)} monthly API-key budget is spent`;
  return `${what}${unpriced}. Every Worker it covers is stopped and none start until you raise the cap or the ${over.scope} ends. ${raise}.`;
}

/** What the Mini-conductor asks before running a model whose cost it cannot know (#35). */
function unpricedQuestion(model: string): string {
  return `A Worker would run on ${model}, whose cost Tacet cannot know: its adapter reports none and no price is known for it, so your budgets cannot count it. Run it anyway in this repo? Answer yes to allow it; anything else refuses it, and its sub-tasks fail. Prices can be added under pricing: in ~/.tacet/config.yaml.`;
}

/**
 * The new cap in an answer that is only a dollar amount (`5`, `$12.50`, `7.25 USD`), or
 * undefined. Anything else (`don't raise past 5`, `1,000`, `.5`) is not a raise: the cap stays and
 * the question is asked again, because a misread here is the one way spending continues.
 */
export function parseUsd(answer: string | undefined): number | undefined {
  const m = /^\$?\s*(\d+(?:\.\d+)?)\s*(?:usd|dollars?)?$/i.exec((answer ?? '').trim());
  if (!m?.[1]) return undefined;
  const n = Number.parseFloat(m[1]);
  return Number.isFinite(n) ? n : undefined;
}

/** A plain yes (`yes`, `y`, `ok`, `run it`, `allow`), and nothing that only contains one. */
export function isYes(answer: string | undefined): boolean {
  return /^(yes|y|ok|okay|allow|run|run it|go|go ahead)[.!]?$/i.test((answer ?? '').trim());
}

function answerText(x: EscalationRecord, mcp = true): string {
  return x.answer !== undefined
    ? mcp
      ? `Answer to your escalation ${x.id}: ${x.answer}`
      : `The user's answer to what you said you needed: ${x.answer}`
    : `Your escalation ${x.id} was resolved without an answer text; continue with your best judgement or ${mcp ? 'escalate again' : 'end your turn saying what you still need'}.`;
}

/**
 * What the Mini-conductor asks the user for a Worker without Tacet's tools whose turn ended
 * blocked (#184): the requests refused in it and the end of its last message, redacted.
 */
function blockedQuestion(run: Run, stopped = false): string {
  // Text the Worker chose, which the Mini-conductor writes as its own: redacted, no controls.
  const refused = run.refused
    .slice(0, 10)
    .map((r) => `- ${redactSecrets(r).replace(CONTROL, ' ')}`);
  const last = redactSecrets(run.lastMessage ?? '')
    .replace(CONTROL, (c) => (c === '\n' ? c : ' '))
    .trim();
  return [
    `A Worker (${run.adapterId}) that cannot escalate by itself stopped with no work done after these requests were refused:`,
    ...refused,
    ...(last
      ? ['', `Its last message: ${last.length > 2000 ? `…${last.slice(-2000)}` : last}`]
      : []),
    '',
    ...(stopped
      ? [
          `It was blocked ${run.blockedInRow} turns in a row, so it has been stopped and this sub-task waits for you. Your answer starts a new Worker session on the same checkout, with your answer in its first message.`,
        ]
      : ['What should it do? Your answer is sent to it as its next message.']),
  ].join('\n');
}

/** A HandoffPacket as text for a Worker's first message (#184): secrets redacted, capped. */
function inlinePacket(packet: HandoffPacket | undefined): string {
  if (packet === undefined)
    return '(not readable: work out what is left from the checkout and the sub-task)';
  // Redacted field by field, so one secret does not blank the whole packet.
  const text = JSON.stringify(redactSecrets(packet));
  return text.length > 16_000 ? `${text.slice(0, 16_000)}…` : text;
}

/**
 * Whether an approval request is for one of the Mini-conductor's own MCP tools. Claude Code asks
 * before every MCP call and names the tool `mcp__<server>__<tool>`; only the exact names of the
 * Mini's tools on its own server match, so a server named `tacet_` or a tool named `tacet__x`
 * does not. Codex 0.167.0 calls a configured MCP server's tools without asking (verified live,
 * #17), so its MCP elicitations are refused like everything else.
 */
export function isOwnMcpTool(e: { toolName?: string | undefined }, serverName: string): boolean {
  // A Worker without the Mini-conductor's server (#184) has none of its tools.
  if (serverName === '') return false;
  return TOOL_NAMES.some((t) => e.toolName === `mcp__${serverName}__${t}`);
}

/**
 * The pid of the running Mini-conductor holding the lock at `lockPath` (`MiniConductorOptions`),
 * or undefined when none is running. For `tacet status` (#21); never takes the lock.
 */
export function miniLockHolder(lockPath: string): number | undefined {
  return processLockHolder(lockPath);
}

/** Conflicting files for a question: repo-relative, at most 20. */
function fileList(files: readonly string[]): string {
  if (files.length === 0) return 'no file named';
  // Names come from Worker commits: keep each one short.
  const name = (f: string) => (f.length > 120 ? `${f.slice(0, 117)}...` : f);
  const shown = files.slice(0, 20).map(name).join(', ');
  return files.length > 20 ? `${shown} and ${files.length - 20} more` : shown;
}

/**
 * An approval of a proposal: exactly "approve", "approved", "yes" or "y" (any case; surrounding
 * spaces and one full stop aside). "yes, but …" or "approve it" are answers, not approvals.
 */
export function isApproval(answer: string): boolean {
  return /^(approve|approved|yes|y)\.?$/i.test(answer.trim());
}
