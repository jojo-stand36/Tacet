import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  type ClientConnection,
  client,
  type InitializeResponse,
  type McpServer,
  type NewSessionResponse,
  ndJsonStream,
  type PermissionOption,
  RequestError,
  type RequestPermissionOutcome,
  type RequestPermissionRequest,
  type SessionNotification,
} from '@agentclientprotocol/sdk';
// Types only: the unstable `session/fork` and `sessionCapabilities.fork` (#146). The runtime stays
// on the stable entrypoint.
import type {
  ForkSessionRequest,
  ForkSessionResponse,
  AgentCapabilities as UnstableAgentCapabilities,
} from '@agentclientprotocol/sdk/unstable';
import {
  type AdapterCapabilities,
  type AgentAdapter,
  type AgentEvent,
  type ApprovalDecision,
  AsyncQueue,
  DeltaScrubber,
  ForkRefusedError,
  type InterruptResult,
  type McpServerConfig,
  mcpHeaderSecrets,
  ProfileRefusedError,
  redactSecrets,
  type SendOptions,
  type SessionHandle,
  type SessionOptions,
  type SessionState,
  scrubbedEvents,
  scrubLiterals,
  type UserInput,
  type WorkerEnvPolicy,
  workerEnv,
} from '@tacet/core';
import {
  checkHostClaudeToken,
  defaultStateDir,
  processGroupAlive,
  processGroupGone,
  repoStateDir,
} from '@tacet/core/node';
import type { AcpAgentSpec } from './agents.js';
import { assertSessionId, removeSessionFiles, sweepSessionFiles } from './session-files.js';
import {
  approvalChoices,
  newTurnState,
  permissionOutcome,
  startTurn,
  stopState,
  type TurnState,
  turnUsage,
  updateToEvents,
} from './turn-v1.js';

/** The ACP protocol version this adapter speaks (v2 is tracked in #85). */
/** Mode drifts set back before a session is ended instead (#145). */
const MAX_MODE_DRIFTS = 2;
export const ACP_PROTOCOL_VERSION = 1;

/** Version of `@agentclientprotocol/sdk` the adapter is built and tested against. */
export const ACP_SDK_VERSION = '2.4.0';

/** ACP's "authentication required" error code. */
const AUTH_REQUIRED = -32000;
/** JSON-RPC "request cancelled" (RFD `request-cancellation`). */
const REQUEST_CANCELLED = -32800;

export class AuthRoutingError extends Error {
  override name = 'AuthRoutingError';
}

export interface AcpAdapterOptions {
  /** The agent to run. */
  agent: AcpAgentSpec;
  /**
   * Replaces the program (the first word of `agent.command`), keeping the agent's arguments, e.g.
   * to run a pinned package's entry point with this Node: `[process.execPath, '<path>/gemini.js']`.
   */
  executable?: string[];
  /** The user's environment, which the Worker gets an allowlist of. Default `process.env`. */
  baseEnv?: Record<string, string | undefined>;
  /**
   * Which of `baseEnv` the Worker gets (#147). Default: the allowlist (`workerEnv`) with the
   * agent's own variables. Interactive sessions may pass `{ inherit: 'all' }`.
   */
  envPolicy?: WorkerEnvPolicy;
  /** Told the names (never values) of the variables left out of each session's environment. */
  onEnvDropped?: (names: string[]) => void;
  /** Told of a start that went ahead with a risk to know about (#291). */
  onWarning?: (message: string) => void;
  /** For tests: the host token path checked at start (#291). Default: Claude Code's fixed one. */
  hostTokenFile?: string;
  /**
   * Milliseconds to wait for the agent to exit after SIGTERM before SIGKILL, and again for the
   * rest of its process group (#181). Default 5000. Worst-case `close()` is about
   * 0.5 s + 2 × this + 1 s.
   */
  killTimeoutMs?: number;
  /** The repo the Workers belong to; keys the agent's own home (`agent.home`). Default: the cwd. */
  repoRoot?: string;
  /** Tacet's state directory, where the agent's own home lives. Default `~/.tacet/state`. */
  stateDir?: string;
  /**
   * Days after its last write that a session's files in the agent's home (`agent.sessionFiles`)
   * are removed, if no Mini-conductor discarded them before (#232). Swept when the adapter first
   * prepares that home. Default 30, as `events.retention.transcript_days`.
   */
  retentionDays?: number;
  /** Receives the agent's stderr (free-form logging; ACP keeps stdout for messages). Scrubbed. */
  stderr?: (text: string, h: SessionHandle) => void;
  /**
   * Values resolved from secret references for this agent (e.g. a key in `agent.env`, #149):
   * scrubbed from every event and from stderr, as are the values of the agent's `apiKeyEnv`.
   * Values shorter than four characters are not.
   */
  secrets?: string[];
}

interface PendingApproval {
  options: PermissionOption[];
  resolve: (o: RequestPermissionOutcome) => void;
}

interface Session {
  handle: SessionHandle;
  proc: ChildProcess;
  conn: ClientConnection;
  acpSessionId: string;
  init: InitializeResponse;
  events: AsyncQueue<AgentEvent>;
  state: SessionState;
  secrets: string[];
  deltas: DeltaScrubber;
  turn: TurnState;
  approvals: Map<string, PendingApproval>;
  /** Input sent while a turn ran: the next turns, in order. */
  queue: string[];
  turning: boolean;
  /** Replayed history of `session/load` is not this session's output. */
  loading: boolean;
  /** The config option that selects the model, when the agent has one. */
  modelOption?: string;
  /** The spec's `sessionMode`, once set, and the config option that sets it, if any (#145). */
  pinnedMode?: { mode: string; configId?: string };
  /** Started: mode drift is acted on only from here on. */
  ready: boolean;
  /** Setting a drifted mode back; further reports wait for it. */
  restoring: boolean;
  /** How often the agent left the pinned mode. */
  drifts: number;
  exited: Promise<void>;
  /**
   * Resolves once the agent has exited and the exit handler's reap of its process group has
   * finished: the one reap of the group (#218). Closing waits on it rather than polling the group
   * again, since an id seen empty may belong to another group by then.
   */
  gone: Promise<void>;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  stderrTail: string;
  closing: boolean;
  ended: boolean;
}

/**
 * One adapter for every Agent Client Protocol agent (#13): newline-delimited JSON-RPC over the
 * agent's stdio, through the official TypeScript SDK. Each session is its own agent process, in
 * its own process group, with the Worker's checkout as its working directory. The Worker's MCP
 * server (and its token) goes to the agent in `session/new` over stdin: never on the command line
 * or on disk.
 *
 * Auth is API key only (owner decision 2026-11-09): a session starts only when one of the agent's
 * key variables is set, and `authenticate` is called only with an API-key method the agent offers,
 * never with a subscription or browser login.
 */
export class AcpAdapter implements AgentAdapter {
  readonly id: string;
  readonly #opts: AcpAdapterOptions;
  readonly #sessions = new Map<string, Session>();
  /** Vendor session ids being resumed by a `start()` still in progress: never swept (#232). */
  readonly #starting = new Map<string, number>();
  /** Agent homes already swept by this adapter (#232). */
  readonly #swept = new Set<string>();

  /** Why unattended Workers may not run on this agent (`AcpAgentSpec.workerRefused`), if so. */
  get workerRefused(): string | undefined {
    return this.#opts.agent.workerRefused;
  }

  constructor(opts: AcpAdapterOptions) {
    const { fork, resume } = opts.agent.capabilities;
    // The adapter forks by `session/fork` only (#146): no emulation, and never without resume.
    if (fork === 'emulated') {
      throw new Error(`${opts.agent.id}: fork 'emulated' is not offered over ACP`);
    }
    if (fork === 'native' && !resume) {
      throw new Error(`${opts.agent.id}: fork 'native' needs resume`);
    }
    this.#opts = opts;
    this.id = opts.agent.id;
  }

  capabilities(): AdapterCapabilities {
    return structuredClone(this.#opts.agent.capabilities);
  }

  async start(opts: SessionOptions): Promise<SessionHandle> {
    const spec = this.#opts.agent;
    const caps = spec.capabilities;
    if (opts.effort !== undefined) {
      throw new ProfileRefusedError('effort', `${spec.id} over ACP has no effort setting`);
    }
    if (opts.contextWindow !== undefined) {
      throw new ProfileRefusedError('contextWindow', `${spec.id} over ACP has one context size`);
    }
    if (opts.resume && !caps.resume) throw new Error(`${spec.id} does not resume sessions`);
    // Declared `mcp: false` (#184): its servers would be dropped without a word, so refuse.
    if (opts.mcpServers?.length && !caps.mcp) {
      throw new Error(`${spec.id} does not connect the MCP servers it is given (capabilities.mcp)`);
    }
    if (opts.resume?.fork && caps.fork !== 'native') {
      throw new ForkRefusedError(spec.id, `${spec.id} does not fork sessions over ACP`);
    }

    const claimed = opts.resume?.vendorSessionId;
    if (claimed !== undefined) this.#starting.set(claimed, (this.#starting.get(claimed) ?? 0) + 1);
    try {
      return await this.#start(opts);
    } finally {
      if (claimed !== undefined) {
        const n = (this.#starting.get(claimed) ?? 1) - 1;
        if (n > 0) this.#starting.set(claimed, n);
        else this.#starting.delete(claimed);
      }
    }
  }

  async #start(opts: SessionOptions): Promise<SessionHandle> {
    const spec = this.#opts.agent;
    const env = this.#env(opts);
    const command = [
      ...(this.#opts.executable ?? spec.command.slice(0, 1)),
      ...spec.command.slice(1),
    ];
    if (opts.model !== undefined && spec.modelArgs) command.push(...spec.modelArgs(opts.model));
    const [cmd, ...args] = command as [string, ...string[]];
    // Its own process group, so close() ends the agent's children too.
    const proc = spawn(cmd, args, {
      cwd: opts.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    // Longest first, so a secret that starts another does not leave that one's end showing.
    // MCP header values are always scrubbed; the others from four characters up.
    const secrets = [
      ...new Set([
        ...mcpHeaderSecrets(opts.mcpServers),
        ...[
          ...(this.#opts.secrets ?? []),
          ...spec.apiKeyEnv.flatMap((name) => env[name] ?? []),
        ].filter((v) => v.length >= 4),
      ]),
    ].sort((a, b) => b.length - a.length);
    const handle: SessionHandle = { id: randomUUID() };
    let s: Session | undefined;
    const exitInfo: { value?: Session['exit']; reaped?: boolean } = {};
    // Resolves only after an `exit`: wait on it only once the process has exited.
    const { promise: gone, resolve: markGone } = Promise.withResolvers<void>();
    const exited = new Promise<void>((resolve) => {
      proc.once('exit', (code, signal) => {
        exitInfo.value = { code, signal };
        if (s) s.exit = exitInfo.value;
        signalGroup(proc, 'SIGTERM');
        resolve();
        // Messages still buffered on stdout (a last prompt response) are read first.
        // The session is reported ended only once its whole process group is gone, so nothing
        // of it still runs (or writes into the worktree) after the error status.
        void drained(proc)
          .then(() => this.#reapGroup(proc))
          .then(() => {
            markGone();
            exitInfo.reaped = true;
            flushStderr();
            if (s) this.#onExit(s);
          });
      });
      proc.on('error', () => resolve());
    });
    let stderrTail = '';
    // Scrubbed a line at a time for known key formats, and across chunks for this session's own
    // secrets, so a token split between two reads is still caught.
    const stderrSecrets = new DeltaScrubber(secrets);
    let stderrLine = '';
    const stderrOut = (raw: string, last = false) => {
      const text = stderrSecrets.push(redactSecrets(raw)) + (last ? stderrSecrets.flush() : '');
      if (!text) return;
      stderrTail = (stderrTail + text).slice(-4000);
      if (s) s.stderrTail = stderrTail;
      this.#opts.stderr?.(text, handle);
    };
    const flushStderr = () => {
      stderrOut(stderrLine, true);
      stderrLine = '';
    };
    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      stderrLine += chunk;
      // A line with no end is passed on once long; key formats are best effort there.
      const cut =
        stderrLine.length > 64 * 1024 ? stderrLine.length : stderrLine.lastIndexOf('\n') + 1;
      if (cut > 0) {
        stderrOut(stderrLine.slice(0, cut));
        stderrLine = stderrLine.slice(cut);
      }
    });
    const stream = ndJsonStream(
      Writable.toWeb(proc.stdin as NonNullable<typeof proc.stdin>) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.stdout as NonNullable<typeof proc.stdout>) as ReadableStream<Uint8Array>,
    );
    const app = client({ name: 'tacet' })
      .onRequest('session/request_permission', ({ params }) =>
        s ? this.#onPermission(s, params) : Promise.resolve({ outcome: { outcome: 'cancelled' } }),
      )
      .onNotification('session/update', ({ params }) => {
        if (s) this.#onUpdate(s, params);
      });
    const conn = app.connect(stream);
    try {
      const init = await conn.agent.request('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        // The agent works in its own checkout: no client file system or terminal.
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'tacet', version: '0.0.0' },
      });
      if (init.protocolVersion !== ACP_PROTOCOL_VERSION) {
        throw new Error(
          `${spec.id} speaks ACP ${init.protocolVersion}, not ${ACP_PROTOCOL_VERSION}`,
        );
      }
      const offered = new Set((init.authMethods ?? []).map((m) => m.id));
      const method = spec.apiKeyAuthMethods.find((id) => offered.has(id));
      if (method) await conn.agent.request('authenticate', { methodId: method });

      const mcpServers = this.#mcpServers(init, opts.mcpServers);
      s = {
        handle,
        proc,
        conn,
        acpSessionId: '',
        init,
        events: new AsyncQueue(),
        state: 'idle',
        secrets,
        deltas: new DeltaScrubber(secrets),
        turn: newTurnState({ costCoversTurnUsage: spec.costCoversTurnUsage === true }),
        approvals: new Map(),
        queue: [],
        turning: false,
        loading: false,
        exited,
        gone,
        ...(exitInfo.value ? { exit: exitInfo.value } : {}),
        stderrTail,
        closing: false,
        ended: false,
        ready: false,
        restoring: false,
        drifts: 0,
      };
      const created = await this.#openSession(s, opts, mcpServers);
      s.acpSessionId = created.sessionId;
      handle.vendorSessionId = created.sessionId;
      const modelOption = (created.configOptions ?? []).find((o) => o.category === 'model');
      if (modelOption) s.modelOption = modelOption.id;
      if (opts.model !== undefined && !spec.modelArgs) await this.#setModel(s, opts.model);
      // Last: an agent may revisit its mode when the model changes.
      if (spec.sessionMode !== undefined) await this.#setMode(s, created, spec.sessionMode);
    } catch (err) {
      s = undefined;
      conn.close();
      proc.stdin?.end();
      await this.#terminate(proc, exited, () => exitInfo.value !== undefined, gone);
      flushStderr();
      if (
        err instanceof ProfileRefusedError ||
        err instanceof AuthRoutingError ||
        err instanceof ForkRefusedError
      ) {
        throw err;
      }
      if (err instanceof RequestError && err.code === AUTH_REQUIRED) {
        throw new AuthRoutingError(
          `${spec.id} needs authentication, and Workers only use an API key: set ${spec.apiKeyEnv.join(' or ') || 'its API key'}`,
        );
      }
      throw new Error(
        `${spec.id} failed to start a session: ${this.#scrub(errorMessage(err), secrets)}${stderrTail ? ` (stderr: ${this.#scrub(stderrTail.slice(-500), secrets)})` : ''}`,
      );
    }
    this.#sessions.set(handle.id, s);
    s.ready = true;
    // An agent that exited during start is reported once its group is gone (the exit handler).
    if (s.exit) {
      if (exitInfo.reaped) this.#onExit(s);
    } else this.#emit(s, { t: 'status', state: 'idle' });
    return handle;
  }

  async send(h: SessionHandle, input: UserInput, opts: SendOptions = {}): Promise<void> {
    const s = this.#live(h);
    if (opts.effort !== undefined) {
      throw new ProfileRefusedError('effort', `${this.id} over ACP has no effort setting`);
    }
    if (opts.model !== undefined) await this.#setModel(s, opts.model);
    s.queue.push(input.text);
    if (!s.turning) void this.#runTurns(s);
  }

  async interrupt(h: SessionHandle): Promise<InterruptResult> {
    const s = this.#live(h);
    s.queue.length = 0;
    if (!s.turning) return {};
    // The spec's cancel flow: notify, then answer every open permission request `cancelled`.
    await s.conn.agent.notify('session/cancel', { sessionId: s.acpSessionId });
    this.#cancelApprovals(s);
    return {};
  }

  async respond(h: SessionHandle, requestId: string, decision: ApprovalDecision): Promise<void> {
    const s = this.#live(h);
    const pending = s.approvals.get(requestId);
    if (!pending) throw new Error(`no pending approval ${requestId}`);
    if (decision.kind === 'cancel') {
      // Cancelling one request cancels the turn: the same flow as interrupt().
      s.queue.length = 0;
      await s.conn.agent.notify('session/cancel', { sessionId: s.acpSessionId });
      this.#cancelApprovals(s);
      return;
    }
    s.approvals.delete(requestId);
    // With a pinned mode, "always" is answered once: agents offer mode changes as their
    // `allow_always` options (claude-agent-acp: "Yes, and use auto mode"; #145).
    const answer: ApprovalDecision =
      s.pinnedMode && decision.kind === 'allow_always'
        ? { ...decision, kind: 'allow_once', persist: false }
        : decision;
    pending.resolve(permissionOutcome(pending.options, answer));
  }

  async close(h: SessionHandle): Promise<void> {
    const s = this.#sessions.get(h.id);
    if (!s || s.closing) return;
    await this.#shutdown(s);
  }

  /**
   * End the session and its whole process group. `error`, when the adapter ends the session itself,
   * is reported only after the processes are gone, so a caller that sees it can rely on nothing of
   * the session still running.
   */
  async #shutdown(s: Session, error?: string): Promise<void> {
    s.closing = true;
    s.queue.length = 0;
    this.#cancelApprovals(s);
    if (!s.ended && !s.exit && s.init.agentCapabilities?.sessionCapabilities?.close) {
      await Promise.race([
        s.conn.agent.request('session/close', { sessionId: s.acpSessionId }).catch(() => {}),
        new Promise((r) => setTimeout(r, 1000).unref()),
      ]);
    }
    s.conn.close();
    s.proc.stdin?.end();
    await this.#terminate(s.proc, s.exited, () => s.exit !== undefined, s.gone);
    if (error !== undefined) this.#setState(s, 'error', error);
    this.#setState(s, 'done');
    s.events.end();
    this.#sessions.delete(s.handle.id);
  }

  /**
   * The closed session `vendorSessionId` will never be resumed (#153, #232): remove its files from
   * the agent's own home (`agent.sessionFiles`), its transcript included. Never the user's own
   * stores, the worktree or the event log. Refused while a session by that id is open or starting.
   */
  async discard(vendorSessionId: string, cwd: string): Promise<void> {
    const spec = this.#opts.agent;
    assertSessionId(vendorSessionId);
    if (!spec.home || !spec.sessionFiles?.length) return;
    if (this.#liveIds().has(vendorSessionId)) {
      throw new Error(`${spec.id} session ${vendorSessionId} is still open`);
    }
    const dir = this.#homeDir(spec, cwd);
    // Never made here: a home that does not exist holds nothing to remove.
    if (!isPrivateDir(dir)) return;
    removeSessionFiles(dir, spec.sessionFiles, vendorSessionId);
  }

  events(h: SessionHandle): AsyncIterable<AgentEvent> {
    const s = this.#sessions.get(h.id);
    if (!s) throw new Error(`unknown session ${h.id}`);
    return s.events;
  }

  status(h: SessionHandle): SessionState {
    return this.#sessions.get(h.id)?.state ?? 'done';
  }

  // ---- internals -------------------------------------------------------------------------

  /**
   * The agent's environment: the allowlist of the user's (#147) without the spec's
   * `userEnvDeny`, then the agent's fixed additions and the session's own variables, unfiltered;
   * `envDeny` goes from all of it.
   */
  #env(opts: SessionOptions): Record<string, string> {
    const spec = this.#opts.agent;
    const filtered = workerEnv(
      this.#opts.baseEnv ?? process.env,
      {
        prefixes: spec.envAllow?.prefixes ?? [],
        names: [...(spec.envAllow?.names ?? []), ...spec.apiKeyEnv],
      },
      this.#opts.envPolicy,
    );
    // Reported before the key check below: a missing key is when the names help most.
    this.#opts.onEnvDropped?.(filtered.dropped);
    const user: Record<string, string | undefined> = { ...filtered.env };
    for (const k of spec.userEnvDeny ?? []) delete user[k];
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries({ ...user, ...spec.env, ...opts.env })) {
      if (v !== undefined) env[k] = v;
    }
    for (const k of spec.envDeny ?? []) delete env[k];
    if (spec.home) env[spec.home.env] = this.#prepareHome(spec, opts.cwd);
    if (spec.apiKeyEnv.length > 0 && !spec.apiKeyEnv.some((k) => env[k])) {
      throw new AuthRoutingError(
        `${spec.id}: Workers use an API key only; set ${spec.apiKeyEnv.join(' or ')}`,
      );
    }
    if (spec.claudeHostToken) {
      // Its key was required just above, so the host's token is only a warning here (#291).
      checkHostClaudeToken({
        hasKey: spec.apiKeyEnv.some((k) => env[k]),
        ...(this.#opts.onWarning ? { warn: this.#opts.onWarning } : {}),
        ...(this.#opts.hostTokenFile !== undefined ? { file: this.#opts.hostTokenFile } : {}),
      });
    }
    return env;
  }

  /**
   * The agent's own home (#150): `<repo state dir>/acp-<agent>`, mode 0700, with its files
   * written afresh (0600) for every session, so the agent never runs on settings it changed.
   */
  #prepareHome(spec: AcpAgentSpec, cwd: string): string {
    const dir = this.#homeDir(spec, cwd);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!isPrivateDir(dir)) throw new Error(`${spec.id}: ${dir} is not a private directory`);
    chmodSync(dir, 0o700);
    if (spec.sessionFiles?.length && !this.#swept.has(dir)) {
      this.#swept.add(dir);
      try {
        sweepSessionFiles(
          dir,
          spec.sessionFiles,
          (this.#opts.retentionDays ?? 30) * 24 * 60 * 60 * 1000,
          this.#liveIds(),
        );
      } catch {
        // Tried again by the next adapter that prepares it; the files are only kept longer.
      }
    }
    for (const [rel, content] of Object.entries(spec.home?.files ?? {})) {
      const path = join(dir, rel);
      if (!path.startsWith(`${dir}/`))
        throw new Error(`${spec.id}: home file ${rel} is outside it`);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // Never written through a symlink a session left in the home.
      for (let d = dirname(path); d !== dir; d = dirname(d)) {
        if (!lstatSync(d).isDirectory()) throw new Error(`${spec.id}: ${d} is not a directory`);
      }
      const tmp = `${path}.tacet-${process.pid}-${randomUUID()}`;
      writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, path);
    }
    return dir;
  }

  /** `<repo state dir>/acp-<agent>`: the agent's own home, keyed by the user's HOME, never a session's. */
  #homeDir(spec: AcpAgentSpec, cwd: string): string {
    const home = (this.#opts.baseEnv ?? process.env).HOME ?? homedir();
    return join(
      repoStateDir(this.#opts.repoRoot ?? cwd, this.#opts.stateDir ?? defaultStateDir(home)),
      `acp-${spec.id.replace(/^acp:/, '')}`,
    );
  }

  /** Vendor ids of the sessions open or being resumed in this adapter. */
  #liveIds(): Set<string> {
    const ids = new Set(this.#starting.keys());
    for (const s of this.#sessions.values()) {
      if (s.handle.vendorSessionId !== undefined) ids.add(s.handle.vendorSessionId);
    }
    return ids;
  }

  #mcpServers(init: InitializeResponse, servers: McpServerConfig[] | undefined): McpServer[] {
    if (!servers?.length) return [];
    if (!init.agentCapabilities?.mcpCapabilities?.http) {
      throw new Error(`${this.id} does not take HTTP MCP servers`);
    }
    return servers.map((m) => ({
      type: 'http' as const,
      name: m.name,
      url: m.url,
      headers: Object.entries(m.headers ?? {}).map(([name, value]) => ({ name, value })),
    }));
  }

  /**
   * `session/new`; for a fork `session/fork` (#146); for a resume `session/resume` or
   * `session/load`, as the agent offers.
   */
  async #openSession(
    s: Session,
    opts: SessionOptions,
    mcpServers: McpServer[],
  ): Promise<NewSessionResponse> {
    const caps = s.init.agentCapabilities;
    const vendorId = opts.resume?.vendorSessionId;
    const sessionMeta = this.#opts.agent.sessionMeta;
    const meta = sessionMeta ? { _meta: { ...sessionMeta } } : {};
    if (vendorId === undefined) {
      return s.conn.agent.request('session/new', { cwd: opts.cwd, mcpServers, ...meta });
    }
    if (opts.resume?.fork) {
      // Unstable ACP (#146): only when this agent advertised it in this session's `initialize`.
      if (!(caps as UnstableAgentCapabilities | undefined)?.sessionCapabilities?.fork) {
        throw new ForkRefusedError(
          this.id,
          `${this.id} did not advertise session/fork in its initialize response`,
        );
      }
      // The stable entrypoint sends any method; only its types leave out the unstable ones. Relies on
      // SDK 2.4.0 `dist/v1/stable/acp.js` `ClientContext.request` → `sendRequest(..., mapResponse)`
      // with no param or response validation: recheck on an SDK bump.
      const request = s.conn.agent.request as unknown as (
        method: 'session/fork',
        params: ForkSessionRequest,
      ) => Promise<ForkSessionResponse>;
      const r = await request.call(s.conn.agent, 'session/fork', {
        sessionId: vendorId,
        cwd: opts.cwd,
        mcpServers,
        ...meta,
      });
      if (typeof r?.sessionId !== 'string' || r.sessionId === '' || r.sessionId === vendorId) {
        throw new Error(`${this.id} answered session/fork without a new session id`);
      }
      return r as NewSessionResponse;
    }
    if (caps?.sessionCapabilities?.resume) {
      const r = await s.conn.agent.request('session/resume', {
        sessionId: vendorId,
        cwd: opts.cwd,
        mcpServers,
        ...meta,
      });
      return { ...r, sessionId: vendorId };
    }
    if (caps?.loadSession) {
      // The agent replays the history as updates before it answers: not this session's output.
      s.loading = true;
      try {
        const r = await s.conn.agent.request('session/load', {
          sessionId: vendorId,
          cwd: opts.cwd,
          mcpServers,
          ...meta,
        });
        return { ...(r ?? {}), sessionId: vendorId };
      } finally {
        s.loading = false;
      }
    }
    throw new Error(`${this.id} offers neither session/resume nor session/load`);
  }

  /** Put the session in `mode`, or fail: an agent left in its own mode may not ask (#145). */
  async #setMode(s: Session, created: NewSessionResponse, mode: string): Promise<void> {
    const option = (created.configOptions ?? []).find((o) => o.category === 'mode');
    if (option && option.type === 'select') {
      const values = option.options.flatMap((o) =>
        'value' in o ? [o.value] : o.options.map((x) => x.value),
      );
      if (!values.includes(mode)) {
        throw new Error(
          `${this.id} offers no session mode ${JSON.stringify(mode)} (it has ${values.join(', ')})`,
        );
      }
      s.pinnedMode = { mode, configId: option.id };
      if (option.currentValue !== mode) {
        const r = await s.conn.agent.request('session/set_config_option', {
          sessionId: s.acpSessionId,
          configId: option.id,
          value: mode,
        });
        const now = (r.configOptions ?? []).find((o) => o.id === option.id)?.currentValue;
        if (now !== mode) {
          throw new Error(`${this.id} did not switch to session mode ${JSON.stringify(mode)}`);
        }
      }
      return;
    }
    const modes = created.modes;
    if (!modes?.availableModes.some((m) => m.id === mode)) {
      throw new Error(`${this.id} offers no session mode ${JSON.stringify(mode)}`);
    }
    s.pinnedMode = { mode };
    if (modes.currentModeId !== mode) {
      await s.conn.agent.request('session/set_mode', { sessionId: s.acpSessionId, modeId: mode });
    }
  }

  /**
   * The agent reported a mode other than the pinned one (#145). Fail closed: the turn is cancelled
   * first, as by `interrupt()`, so nothing more runs in that mode; then the mode is set back. A
   * switch that fails or is not reported, or a third drift, ends the session.
   */
  #onDrift(s: Session, now: string): void {
    if (!s.ready || s.restoring || s.closing || s.ended || s.exit || !s.pinnedMode) return;
    s.restoring = true;
    s.drifts += 1;
    this.#restoreMode(s, now)
      .catch(() => {})
      .finally(() => {
        s.restoring = false;
      });
  }

  async #restoreMode(s: Session, now: string): Promise<void> {
    const pin = s.pinnedMode;
    if (!pin) return;
    const left = `${this.id} left session mode ${JSON.stringify(pin.mode)} for ${JSON.stringify(now)}`;
    s.queue.length = 0;
    if (s.turning) await s.conn.agent.notify('session/cancel', { sessionId: s.acpSessionId });
    this.#cancelApprovals(s);
    let failure: string | undefined;
    if (s.drifts > MAX_MODE_DRIFTS) failure = `it did so ${s.drifts} times`;
    else {
      try {
        if (pin.configId !== undefined) {
          const r = await s.conn.agent.request('session/set_config_option', {
            sessionId: s.acpSessionId,
            configId: pin.configId,
            value: pin.mode,
          });
          const value = (r.configOptions ?? []).find((o) => o.id === pin.configId)?.currentValue;
          if (value !== pin.mode) failure = 'it did not switch back';
        } else {
          // `session/set_mode` answers nothing to check: the agent is trusted here.
          await s.conn.agent.request('session/set_mode', {
            sessionId: s.acpSessionId,
            modeId: pin.mode,
          });
        }
      } catch (err) {
        failure = `it could not be set back: ${this.#scrub(errorMessage(err), s.secrets)}`;
      }
    }
    // An agent that exited is reported by the exit handler, with its own reason.
    if (s.closing || s.ended || s.exit) return;
    if (failure === undefined) {
      this.#emit(s, {
        t: 'status',
        state: s.state,
        message: `${left}: turn cancelled, mode set back`,
      });
      return;
    }
    await this.#shutdown(s, `${left}; ${failure}: session ended`);
  }

  async #setModel(s: Session, model: string): Promise<void> {
    if (!s.modelOption) {
      throw new ProfileRefusedError(
        'model',
        `${this.id} over ACP has no model config option; the model is chosen at launch`,
      );
    }
    await s.conn.agent.request('session/set_config_option', {
      sessionId: s.acpSessionId,
      configId: s.modelOption,
      value: model,
    });
  }

  /** Run queued input as prompt turns, one at a time. */
  async #runTurns(s: Session): Promise<void> {
    s.turning = true;
    try {
      for (let text = s.queue.shift(); text !== undefined; text = s.queue.shift()) {
        if (s.ended || s.closing) return;
        this.#setState(s, 'running');
        let state: SessionState = 'idle';
        let message: string | undefined;
        startTurn(s.turn);
        try {
          const r = await s.conn.agent.request('session/prompt', {
            sessionId: s.acpSessionId,
            prompt: [{ type: 'text', text }],
          });
          const usage = turnUsage(r, s.turn);
          if (usage) this.#emit(s, usage);
          ({ state, message } = stopState(r.stopReason));
        } catch (err) {
          if (!(err instanceof RequestError)) {
            // The connection broke: if the agent died, its exit is the one error to report.
            await Promise.race([s.exited, new Promise((r) => setTimeout(r, 1000).unref())]);
            if (s.exit) return;
          }
          if (s.ended || s.closing) return;
          if (err instanceof RequestError && err.code === REQUEST_CANCELLED) {
            state = 'cancelled';
          } else {
            state = 'error';
            message = this.#scrub(errorMessage(err), s.secrets);
          }
        }
        if (s.ended || s.closing) return;
        this.#cancelApprovals(s);
        this.#setState(s, state, message);
      }
    } finally {
      s.turning = false;
    }
  }

  #onUpdate(s: Session, n: SessionNotification): void {
    if (s.loading || s.ended || n.sessionId !== s.acpSessionId) return;
    const u = n.update;
    const pin = s.pinnedMode;
    if (pin) {
      const now =
        u.sessionUpdate === 'current_mode_update'
          ? u.currentModeId
          : u.sessionUpdate === 'config_option_update' && pin.configId !== undefined
            ? u.configOptions.find((o) => o.id === pin.configId)?.currentValue
            : undefined;
      if (now !== undefined && now !== pin.mode) this.#onDrift(s, String(now));
    }
    for (const e of updateToEvents(u, s.turn)) this.#emit(s, e);
  }

  #onPermission(
    s: Session,
    req: RequestPermissionRequest,
  ): Promise<{ outcome: RequestPermissionOutcome }> {
    if (s.ended || s.closing || req.sessionId !== s.acpSessionId) {
      return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    }
    const id = `perm-${randomUUID()}`;
    return new Promise((resolve) => {
      s.approvals.set(id, {
        options: req.options,
        resolve: (outcome) => resolve({ outcome }),
      });
      const tc = req.toolCall;
      this.#emit(s, {
        t: 'approval.request',
        id,
        summary: tc.title || tc.name || tc.kind || 'tool call',
        toolName: tc.name || tc.kind || 'tool',
        // With a pinned mode "always" is answered once, so it is not offered (#145).
        options: approvalChoices(req.options).filter(
          (o) => !(s.pinnedMode && o === 'allow_always'),
        ),
        ...(tc.rawInput !== undefined ? { requestedGrant: { input: tc.rawInput } } : {}),
      });
    });
  }

  /** Answer every open permission request `cancelled`, as the cancel flow requires. */
  #cancelApprovals(s: Session): void {
    for (const p of s.approvals.values()) p.resolve({ outcome: 'cancelled' });
    s.approvals.clear();
  }

  #onExit(s: Session): void {
    if (s.closing || s.ended) return;
    s.ended = true;
    this.#cancelApprovals(s);
    const code = s.exit?.signal ?? s.exit?.code;
    const tail = s.stderrTail ? `: ${s.stderrTail.slice(-500)}` : '';
    this.#setState(s, 'error', `${this.id} exited (${code ?? 'unknown'})${tail}`);
    s.events.end();
  }

  /**
   * Every event leaves through here: known key formats and this session's secrets are scrubbed,
   * across streamed deltas too (#109).
   */
  #emit(s: Session, e: AgentEvent): void {
    for (const out of scrubbedEvents(s.deltas, s.secrets, e)) s.events.push(out);
  }

  #setState(s: Session, state: SessionState, message?: string): void {
    s.state = state;
    this.#emit(s, { t: 'status', state, ...(message !== undefined ? { message } : {}) });
  }

  #scrub(text: string, secrets: readonly string[]): string {
    return scrubLiterals(redactSecrets(text), secrets);
  }

  async #terminate(
    proc: ChildProcess,
    exited: Promise<void>,
    hasExited: () => boolean,
    gone: Promise<void>,
  ) {
    const within = (ms: number) =>
      Promise.race([
        exited.then(() => true),
        new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref()),
      ]);
    const timeout = this.#opts.killTimeoutMs ?? 5000;
    if (!(await within(Math.min(500, timeout)))) {
      if (!hasExited()) signalGroup(proc, 'SIGTERM');
      if (!(await within(timeout))) {
        if (!hasExited()) signalGroup(proc, 'SIGKILL');
        await exited;
      }
    }
    // The agent's own children (claude-agent-acp's Claude Code, its MCP servers) got SIGTERM
    // when it exited, but may still be shutting down and writing: wait for the whole group, so
    // nothing of a closed session is left running (#181 CI). The exit handler reaps the group,
    // once (#218). A process that never exited (it failed to spawn) has no group to wait for; an
    // `error` after a spawn without an `exit` cannot happen here (signals go through process.kill).
    await (hasExited() ? gone : this.#reapGroup(proc));
  }

  /**
   * Once the leader has exited (and the group had SIGTERM), wait for the rest of its group, then
   * SIGKILL what is left. SIGKILL only right after seeing a running member: a pid is not reused
   * while it is the id of a group with members, so this cannot reach a reused group id. Called
   * once per process: never again once its group has been seen empty.
   */
  async #reapGroup(proc: ChildProcess): Promise<void> {
    const timeout = this.#opts.killTimeoutMs ?? 5000;
    if (!(await processGroupGone(proc.pid, timeout)) && proc.pid !== undefined) {
      if (processGroupAlive(proc.pid)) signalGroup(proc, 'SIGKILL');
      await processGroupGone(proc.pid, 1000);
    }
  }

  #live(h: SessionHandle): Session {
    const s = this.#sessions.get(h.id);
    if (!s || s.closing) throw new Error(`unknown or closed session ${h.id}`);
    // Exited but not yet reported (its group is still being reaped) counts as ended.
    if (s.ended || s.exit)
      throw new Error(`session ${h.id} has ended (${s.exit ? 'exited' : s.state})`);
    return s;
  }
}

/** Resolves once the agent's stdout has ended (or after a second, if a grandchild holds it). */
function drained(proc: ChildProcess): Promise<void> {
  const out = proc.stdout;
  if (!out || out.readableEnded || out.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const t = setTimeout(resolve, 1000);
    t.unref();
    out.once('close', () => {
      clearTimeout(t);
      resolve();
    });
  });
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Signal the process group `proc` leads (POSIX), or just `proc`. Already-gone is fine. */
function signalGroup(proc: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (proc.pid !== undefined && process.platform !== 'win32') process.kill(-proc.pid, signal);
    else proc.kill(signal);
  } catch {
    // ESRCH: nothing left to signal.
  }
}

/** A real directory (not a symlink) of the current user. */
function isPrivateDir(path: string): boolean {
  try {
    const st = lstatSync(path);
    return st.isDirectory() && (!process.getuid || st.uid === process.getuid());
  } catch {
    return false;
  }
}
