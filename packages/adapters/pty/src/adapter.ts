import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  authEnv,
  claudeEnvAllow,
  type HeldResidue,
  type MountCheck,
  mergeSettings,
  refuseSharedCwd,
  releaseClaudeTmpdir,
  releaseSessionResidue,
  removeClaudeConfigDir,
  repoOf,
  residueSnapshot,
  SANDBOX_ENV,
  type SandboxResidue,
  type SessionSandbox,
  sessionSandbox,
  sweepClaudeConfigDirs,
  sweepClaudeTmpdirs,
  withSubprocessScrub,
  writeMcpConfig,
} from '@tacet/adapter-claude-sdk/launch';
import {
  type AdapterCapabilities,
  type AgentAdapter,
  type AgentEvent,
  type AgentTerminal,
  type ApprovalDecision,
  AsyncQueue,
  ForkRefusedError,
  type InterruptResult,
  mcpHeaderSecrets,
  ProfileRefusedError,
  promptCommandPrefix,
  redactSecrets,
  type SendOptions,
  type SessionHandle,
  type SessionOptions,
  type SessionState,
  scrubLiterals,
  type UserInput,
  type WorkerEnvPolicy,
  workerEnv,
} from '@tacet/core';
import {
  defaultStateDir,
  removeSessionFile,
  repoStateDir,
  sweepStaleSessionFiles,
  writeSessionFile,
} from '@tacet/core/node';
import {
  allowPermission,
  type ClaudeHook,
  claudeArgs,
  claudeHookSettings,
  denyPermission,
  parseClaudeHook,
  prepareClaudeConfigDir,
  preToolUseDecision,
} from './claude.js';
import { type HookBody, HookServer } from './hook-server.js';
import { loadPty, type Pty, type SpawnPty } from './pty.js';
import { TerminalBuffer } from './terminal.js';
import {
  contextWindow,
  findTranscript,
  type TranscriptCall,
  TranscriptReader,
} from './transcript.js';

/**
 * What interactive Claude Code in a PTY honestly supports (#15), verified on 2.1.319:
 * - no streaming: the reply's text arrives once, from the `Stop` hook (`last_assistant_message`);
 * - approvals round-trip through the `PermissionRequest` hook (allow or deny answered over HTTP);
 * - Esc ends a turn (the binary sends no `Stop` for it, so the adapter reports `cancelled`);
 * - a prompt submitted while a turn still runs joins it under that turn's `prompt_id`, then runs
 *   under a new, unannounced one (#190): turns are matched to what was typed by the prompt text;
 * - resume by session id (`--resume`) in the session's own config directory; no fork yet;
 * - usage from the session's own transcript (#255), one event per model call before the turn's
 *   end, no cost; the context gauge only when the model's window is in the verified table (a
 *   model id not in it gets none, and fails the conformance context probe until it is added);
 * - the model is chosen at launch (`--model`).
 */
export const CLAUDE_PTY_CAPABILITIES: AdapterCapabilities = {
  streaming: false,
  liveInput: false,
  approvals: 'roundtrip',
  interrupt: 'turn',
  resume: true,
  // Claude Code reads Tacet's MCP config file (`--mcp-config`).
  mcp: true,
  fork: 'none',
  usage: { live: true, context: true, cost: 'none' },
  modelSwitch: 'launch-only',
  injectContext: false,
};

export interface PtyAdapterOptions {
  /** The `claude` executable (and any leading arguments). Default `['claude']` on PATH. */
  command?: string[];
  /** The user's environment, which the Worker gets an allowlist of. Default `process.env`. */
  baseEnv?: Record<string, string | undefined>;
  /** Which of `baseEnv` the Worker gets (#147). Default: the allowlist. */
  envPolicy?: WorkerEnvPolicy;
  /** Told the names (never values) of the variables left out of each session's environment. */
  onEnvDropped?: (names: string[]) => void;
  /** Told of a start that went ahead with a risk to know about (#291). */
  onWarning?: (message: string) => void;
  /**
   * For tests: where sessions' private temp dirs are made and stale ones swept (#326). Default
   * `os.tmpdir()`.
   */
  tmpRoot?: string;
  /**
   * For tests: a fresh check of which paths a live process holds as mount points, asked once for
   * each cleanup of sandbox residue (a start's, a close's, the sweep's; #391). Default: the live
   * mount tables.
   */
  mountCheck?: () => MountCheck;
  /** For tests: the host token path checked at start (#291). Default: Claude Code's fixed one. */
  hostTokenFile?: string;
  /**
   * The repo the Workers belong to; keys the state directory. Default: the repo of the session's
   * cwd (the main checkout, for a git worktree), else the cwd itself.
   */
  repoRoot?: string;
  /** Tacet's state directory. Default `~/.tacet/state`. */
  stateDir?: string;
  /**
   * Days after its last write that a session's Claude config directory (its transcript) is
   * removed, if no Mini-conductor discarded it before (#153). Swept when the adapter starts its
   * first session for a repo. Default 30, as `events.retention.transcript_days`.
   */
  retentionDays?: number;
  /** Directory for per-session secret files (hook settings, MCP config). Default core's. */
  sessionFileDir?: string;
  /** Milliseconds `start()` waits for the session to report it is ready. Default 30000. */
  startTimeoutMs?: number;
  /**
   * Milliseconds a typed prompt may go unacknowledged (no `UserPromptSubmit`) before the session
   * is reported as `waiting_input`: something in the terminal holds it up. Default 15000.
   */
  ackTimeoutMs?: number;
  /**
   * Longest wait, after a turn's `Stop`, for its last call to reach the transcript before the
   * turn's end is reported (#255). Default 1000.
   */
  usageWaitMs?: number;
  /**
   * Longest wait after `SessionStart` for the interface to take input (it turns on bracketed
   * paste) before `start()` fails. Default 30000.
   */
  inputReadyTimeoutMs?: number;
  /** Name of Tacet's own MCP server in the Worker's config: its tools never ask. Default `tacet`. */
  tacetMcpServer?: string;
  /** Milliseconds `close()` waits for Claude Code to exit by itself before SIGTERM. Default 3000. */
  exitTimeoutMs?: number;
  /** Milliseconds to wait after SIGTERM before SIGKILL. Default 5000. */
  killTimeoutMs?: number;
  /** Terminal size. Default 200 × 50. */
  cols?: number;
  rows?: number;
  /**
   * Whether the commands the Worker runs get its credentials stripped (#150). Default `true`;
   * `false` is honoured only with `spawn` (a test that replaces Claude Code).
   */
  subprocessScrub?: boolean;
  /** Replaces node-pty; for tests. */
  spawn?: SpawnPty;
}

interface PendingApproval {
  reply: (out?: object) => void;
  toolUseId: string | undefined;
}

/** A tool call that started (`PreToolUse`) and has no result yet. */
interface OpenTool {
  id: string;
  name: string;
  /** Its input, as stable JSON: a `PermissionRequest` carries no tool id, only name and input. */
  input: string;
}

interface Session {
  handle: SessionHandle;
  pty: Pty;
  events: AsyncQueue<AgentEvent>;
  state: SessionState;
  secrets: string[];
  /** Under the scrub: the checkout and HOME, and which placeholder paths they had (#263). */
  placeholders: SandboxResidue | undefined;
  /** Under the scrub: its private temp dir, removed at close (#326). */
  tmpDir: string | undefined;
  /** Under the scrub, when it may run Bash: its second private dir, in HOME, removed at close (#393). */
  sandboxTmpDir: string | undefined;
  hookKey: string;
  files: string[];
  approvals: Map<string, PendingApproval>;
  /** Tool calls that started and have no result yet, oldest first. */
  openTools: OpenTool[];
  /** The `prompt_id` of the turn in progress, from its `UserPromptSubmit`. */
  promptId: string | undefined;
  /** A prompt is being typed: input sent meanwhile is queued. */
  typing: boolean;
  /**
   * `prompt_id`s of turns that are not the one in progress (cancelled, joined, or seen while no
   * turn of Tacet's owned an id): their hooks are stale whenever they arrive. Kept small.
   */
  staleIds: Set<string>;
  /** The text of the prompt typed last, until its `UserPromptSubmit` arrives. */
  typedPrompt: string | undefined;
  /** The text of the turn in progress. */
  currentPrompt: string | undefined;
  /**
   * The text of the last cancelled turn, so its `UserPromptSubmit` is known even when it arrives
   * after the cancel (and so before its `prompt_id` could be recorded).
   */
  cancelledPrompt: string | undefined;
  /** The cancelled prompt was typed but not acknowledged: its submit may still arrive. */
  cancelledUnacked: boolean;
  /**
   * The typed prompt joined a turn that was still running (#190), under that turn's id. Claude
   * Code ends that turn (`Stop` with the joined id) and then runs the prompt under a new id that
   * no `UserPromptSubmit` announces: `awaitStop` until that `Stop`, then `armed` to take the next
   * new id.
   */
  join: { id: string; stage: 'awaitStop' | 'armed' } | undefined;
  /** Bumped by a cancel or close, so a prompt being typed stops typing. */
  epoch: number;
  /** Fires when a typed prompt was not acknowledged in time. */
  ackTimer: NodeJS.Timeout | undefined;
  /** Tool calls whose result was reported. */
  finished: Set<string>;
  queue: string[];
  /** When the last turn was cancelled (Esc, or a denial that interrupts). */
  cancelledAt: number;
  /** When the terminal last showed output. */
  lastOutputAt: number;
  /** What `terminal()` shows. */
  screen: TerminalBuffer;
  ready: () => void;
  exited: Promise<void>;
  exit?: { exitCode: number; signal?: number };
  closing: boolean;
  /**
   * The turn's `Stop` came and its end waits for its usage (#255): Claude Code is done, so an
   * interrupt now ends the turn as finished instead of cancelling it.
   */
  ending: { message: string | undefined } | undefined;
  ended: boolean;
  /** The session's own transcript, read for token usage when a turn ends (#255). */
  transcript: TranscriptReader;
  /** The context window for a call's model. */
  contextMax: (model: string | undefined) => number | undefined;
}

const ESC = '\x1b';
/** Bracketed paste mode on: the interface reads input from here on (verified live, #15). */
const PASTE_MODE_ON = '\x1b[?2004h';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A timer that never keeps the process alive, for deadlines raced against other promises. */
const deadline = (ms: number) => new Promise((r) => setTimeout(r, ms).unref());

/** The hook forwarder's entry point: the compiled `.js`, or the `.ts` source in a checkout. */
function forwardScript(): string {
  const js = fileURLToPath(new URL('./hook-forward.js', import.meta.url));
  return existsSync(js) ? js : fileURLToPath(new URL('./hook-forward.ts', import.meta.url));
}

const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * Runs interactive Claude Code in a pseudo-terminal and derives its state from Claude Code's
 * hooks (#15): the fallback for a CLI with no structured interface. Each session has its own
 * process group, its own Claude config directory, and a 0600 hook settings file outside the
 * worktree holding its hook token. Workers use an API key only (owner decision 2026-11-09): the
 * PTY route never runs an unattended Worker on a subscription login.
 */
export class PtyAdapter implements AgentAdapter {
  readonly id = 'pty:claude';
  readonly #opts: PtyAdapterOptions;
  readonly #sessions = new Map<string, Session>();
  readonly #hooks = new HookServer();
  #swept = false;
  /** Whether the private temp dirs crashed hosts left were swept (#326, #391). */
  #sweptTmp = false;
  /**
   * Closed sessions whose sandbox residue a command still held as mount points, with their private
   * temp dirs: tried again at each start and close (#391).
   */
  #held: HeldResidue[] = [];
  /** Whether `onWarning` was told that the mount tables could not be read (#391): once. */
  #warnedMounts = false;
  /** Claude config roots (`<repo state>/claude-pty`) already swept for old sessions. */
  readonly #sweptRoots = new Set<string>();

  /** Told once per adapter that the residue cleanup can't tell what is held, so it keeps it all. */
  readonly #mountsUnknown = (): void => {
    if (this.#warnedMounts) return;
    this.#warnedMounts = true;
    this.#opts.onWarning?.(
      "can't read which files and folders running sandboxed commands hold (in /proc): the empty files and folders Claude Code's sandbox leaves, and the sessions' private temp dirs, are kept rather than removed (#391)",
    );
  };

  constructor(opts: PtyAdapterOptions = {}) {
    this.#opts = opts;
  }

  capabilities(): AdapterCapabilities {
    return structuredClone(CLAUDE_PTY_CAPABILITIES);
  }

  async start(opts: SessionOptions): Promise<SessionHandle> {
    if (opts.effort !== undefined) {
      throw new ProfileRefusedError('effort', 'the PTY adapter does not set an effort');
    }
    if (opts.contextWindow !== undefined) {
      throw new ProfileRefusedError('contextWindow', 'the PTY adapter does not set a context size');
    }
    if (opts.resume?.fork) {
      throw new ForkRefusedError(this.id, 'the PTY adapter does not fork sessions');
    }
    // It names a directory and goes on the command line: only a session id Claude Code made.
    if (opts.resume && !UUID.test(opts.resume.vendorSessionId)) {
      throw new Error('a PTY session to resume is named by its UUID');
    }
    const spawn = this.#opts.spawn ?? (await loadPty());
    if (!this.#swept) {
      this.#swept = true;
      try {
        sweepStaleSessionFiles(this.#opts.sessionFileDir);
      } catch {
        // Tried again by the next adapter that starts.
      }
    }

    // Environment: the allowlist of the user's (#147), checked for an API key, then Tacet's own.
    const base = this.#opts.baseEnv ?? process.env;
    const filtered = workerEnv(
      base,
      claudeEnvAllow({ ...base, ...opts.env }),
      this.#opts.envPolicy,
    );
    this.#opts.onEnvDropped?.(filtered.dropped);
    const keyed = authEnv(
      'api_key',
      { ...filtered.env, ...opts.env },
      {
        ...(this.#opts.onWarning ? { warn: this.#opts.onWarning } : {}),
        ...(this.#opts.hostTokenFile !== undefined ? { file: this.#opts.hostTokenFile } : {}),
      },
    );
    // The commands the Worker runs never see its key (#150).
    const scrub = !(this.#opts.subprocessScrub === false && this.#opts.spawn);
    const env = scrub ? { ...withSubprocessScrub(keyed), ...SANDBOX_ENV } : keyed;
    if (!this.#sweptTmp) {
      // Once per adapter, before this session's snapshot, so what the sweep removes is not taken
      // for the user's; its records must name the HOME this adapter's sessions run with (#391).
      this.#sweptTmp = true;
      sweepClaudeTmpdirs(this.#opts.tmpRoot, env.HOME, this.#opts.mountCheck, this.#mountsUnknown);
      // Those of sessions that may run Bash are in HOME (#393).
      if (env.HOME && isAbsolute(env.HOME)) {
        sweepClaudeTmpdirs(env.HOME, env.HOME, this.#opts.mountCheck, this.#mountsUnknown, true);
      }
    }
    // What earlier sessions' commands still held at close: tried again before this snapshot (#391).
    this.#held = releaseSessionResidue(this.#held, this.#opts.mountCheck, this.#mountsUnknown);

    const vendorSessionId = opts.resume?.vendorSessionId ?? randomUUID();
    const handle: SessionHandle = { id: randomUUID(), vendorSessionId };
    const cwd = realpathSync(opts.cwd);
    // The sandbox makes its cwd a write root and leaves placeholders there: never a shared dir.
    if (scrub) refuseSharedCwd(cwd, base, keyed.HOME);
    // The sandbox the scrub turns on leaves empty placeholders in the checkout and the HOME it
    // runs with, and mount points there and above when Claude Code dies mid-command; removed at
    // close, or by the sweep when the host died (#263, #391).
    const placeholders = scrub ? residueSnapshot(cwd, env.HOME) : undefined;
    // From the user's environment, not the Worker's: where state lives never depends on a session.
    const home = (this.#opts.baseEnv ?? process.env).HOME ?? homedir();
    const root = this.#configRoot(cwd, home);
    const configDir = join(root, vendorSessionId);
    if (!this.#sweptRoots.has(root)) {
      this.#sweptRoots.add(root);
      try {
        const live = new Set([...this.#sessions.values()].map((x) => x.handle.vendorSessionId));
        live.add(vendorSessionId);
        sweepClaudeConfigDirs(
          root,
          (this.#opts.retentionDays ?? 30) * 24 * 60 * 60 * 1000,
          new Set([...live].filter((v): v is string => v !== undefined)),
        );
      } catch {
        // Tried again by the next adapter that starts; the directories are only kept longer.
      }
    }
    if (opts.resume && !existsSync(configDir)) {
      throw new Error(`no PTY session ${vendorSessionId} to resume`);
    }
    // A new session that fails to start leaves no directory; a resumed one keeps its own. Its
    // private temp dir goes either way.
    let tmpDir: string | undefined;
    let sandboxTmpDir: string | undefined;
    let narrowing: SessionSandbox['settings'];
    const dropDir = () => {
      if (tmpDir) releaseClaudeTmpdir(tmpDir);
      if (sandboxTmpDir) releaseClaudeTmpdir(sandboxTmpDir);
      if (!opts.resume) removeClaudeConfigDir(root, vendorSessionId);
    };
    try {
      prepareClaudeConfigDir(configDir, {
        cwd,
        ...(env.ANTHROPIC_API_KEY ? { apiKey: env.ANTHROPIC_API_KEY } : {}),
      });
      if (scrub) {
        // Claude Code's own temp files and the sandbox's placeholders in a dir of this
        // session's, not the shared temp dir (#326). Interactive Claude Code always offers Bash
        // (Tacet decides each call, #206), so its write roots are narrowed and the sandbox's temp
        // dir, which its commands write, is in HOME (#393).
        // Its record names what the sandbox may leave, for the sweep after a crash (#391).
        const made = sessionSandbox({
          bash: true,
          cwd,
          home: env.HOME,
          env,
          root: this.#opts.tmpRoot,
          residue: placeholders,
        });
        for (const w of made.warnings) this.#opts.onWarning?.(w);
        tmpDir = made.tmpDir;
        sandboxTmpDir = made.sandboxTmpDir;
        Object.assign(env, made.env);
        narrowing = made.settings;
      }
    } catch (err) {
      dropDir();
      throw err;
    }

    const files: string[] = [];
    const fileOpts = {
      worktree: cwd,
      ...(this.#opts.sessionFileDir !== undefined ? { dir: this.#opts.sessionFileDir } : {}),
    };
    let s: Session | undefined;
    let ready!: () => void;
    const readyP = new Promise<void>((r) => {
      ready = r;
    });
    const early: HookBody[] = [];
    const reg = await this.#hooks
      .register((body, reply, onAbort) => {
        if (s) this.#onHook(s, body, reply, onAbort);
        else {
          early.push(body);
          reply();
        }
      })
      .catch((err: unknown) => {
        dropDir();
        throw err;
      });
    const secrets = [reg.token.reveal(), ...mcpHeaderSecrets(opts.mcpServers)];
    try {
      const hookFile = writeSessionFile(
        `${handle.id}.hook.json`,
        JSON.stringify({ url: reg.url, token: reg.token.reveal() }),
        fileOpts,
      );
      files.push(hookFile);
      const forward = `${shellQuote(process.execPath)} ${shellQuote(forwardScript())} ${shellQuote(hookFile)}`;
      const settingsPath = writeSessionFile(
        `${handle.id}.settings.json`,
        // Merged deep, the narrowing winning: nothing in the hook settings can undo it (#393).
        JSON.stringify(mergeSettings(claudeHookSettings({ forward }), narrowing)),
        fileOpts,
      );
      files.push(settingsPath);
      let mcpConfigPath: string | undefined;
      if (opts.mcpServers?.length) {
        mcpConfigPath = writeMcpConfig(opts.mcpServers, {
          sessionId: handle.id,
          ...fileOpts,
        });
        files.push(mcpConfigPath);
      }
      const command = this.#opts.command ?? ['claude'];
      const args = [
        ...command.slice(1),
        ...claudeArgs({
          settingsPath,
          ...(opts.resume ? { resume: vendorSessionId } : { sessionId: vendorSessionId }),
          ...(opts.model !== undefined ? { model: opts.model } : {}),
          ...(mcpConfigPath ? { mcpConfigPath } : {}),
        }),
      ];
      const ptyEnv: Record<string, string> = {
        ...env,
        CLAUDE_CONFIG_DIR: configDir,
        // Prompts are typed verbatim: Claude Code would otherwise read an `@path` mention into
        // the prompt, outside the working directory too, with no hook or permission request, and
        // a Worker's prompt can carry text a Worker wrote (a `verify` command's output). Verified
        // live on 2.1.319, inline, at a line start and in a code fence; documented from 2.1.299
        // (code.claude.com/docs/en/env-vars, checked 2026-11-10). Set here, last, so no base
        // environment can unset it; Claude Code ignores it in project settings anyway (#226).
        CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1',
        // Every Worker's config dir is fresh, so each start is a "first interactive launch", on
        // which Claude Code git-clones the official plugin marketplace into it: a network fetch
        // and plugin content Tacet never asked for. Seen live on 2.1.319; the switch is on
        // code.claude.com/docs/en/env-vars (checked 2026-11-11), and the broader
        // CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC does not cover it (#288). Set last, as above.
        CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
        TERM: env.TERM ?? 'xterm-256color',
        // The hook endpoint is local: never through a proxy the user has set.
        NO_PROXY: [env.NO_PROXY, '127.0.0.1'].filter(Boolean).join(','),
        no_proxy: [env.no_proxy, '127.0.0.1'].filter(Boolean).join(','),
      };
      const pty = spawn(command[0] ?? 'claude', args, {
        cwd,
        env: ptyEnv,
        cols: this.#opts.cols ?? 200,
        rows: this.#opts.rows ?? 50,
      });
      let resolveExit!: () => void;
      const exited = new Promise<void>((r) => {
        resolveExit = r;
      });
      s = {
        handle,
        pty,
        events: new AsyncQueue(),
        state: 'idle',
        secrets,
        placeholders,
        tmpDir,
        sandboxTmpDir,
        hookKey: reg.key,
        files,
        approvals: new Map(),
        openTools: [],
        promptId: undefined,
        typing: false,
        staleIds: new Set(),
        epoch: 0,
        ackTimer: undefined,
        finished: new Set(),
        queue: [],
        cancelledAt: 0,
        lastOutputAt: 0,
        typedPrompt: undefined,
        currentPrompt: undefined,
        cancelledPrompt: undefined,
        cancelledUnacked: false,
        join: undefined,
        screen: new TerminalBuffer(this.#opts.cols ?? 200, this.#opts.rows ?? 50),
        ready,
        exited,
        closing: false,
        ended: false,
        ending: undefined,
        transcript: new TranscriptReader(() => findTranscript(configDir, vendorSessionId)),
        // `--model`, else the model Claude Code reads from its environment.
        contextMax: (model) => contextWindow(model, opts.model ?? ptyEnv.ANTHROPIC_MODEL, ptyEnv),
      };
      const session = s;
      // A resumed session's earlier calls were reported by the run that made them.
      if (opts.resume) session.transcript.skip();
      // The terminal itself is not an event stream; it is drained so the child never blocks, and
      // watched only for the moment the interface takes input (see below). The tail of the last
      // chunk is kept so the sequence is found across chunk boundaries.
      let inputReady = false;
      let tail = '';
      let onInputReady: () => void = () => {};
      const inputReadyP = new Promise<void>((r) => {
        onInputReady = r;
      });
      pty.onData((d) => {
        session.lastOutputAt = Date.now();
        session.screen.push(d);
        if (inputReady) return;
        const seen = tail + d;
        if (seen.includes(PASTE_MODE_ON)) {
          inputReady = true;
          onInputReady();
        }
        tail = seen.slice(-PASTE_MODE_ON.length);
      });
      pty.onExit((e) => {
        session.exit = e;
        resolveExit();
        ready();
        this.#onExit(session);
      });
      for (const b of early)
        this.#onHook(
          session,
          b,
          () => {},
          () => {},
        );
      const timeout = this.#opts.startTimeoutMs ?? 30_000;
      const started = await Promise.race([
        readyP.then(() => true),
        deadline(timeout).then(() => false),
      ]);
      if (!started || session.exit) {
        throw new Error(
          session.exit
            ? `claude exited during start (code ${session.exit.exitCode})`
            : `claude did not report ready within ${timeout} ms`,
        );
      }
      // `SessionStart` comes before the interface reads input: a prompt typed then was lost, or
      // its Enter was (verified live). The interface turns on bracketed paste when it takes
      // input; typed from then on, prompts were taken every time, under load too.
      const takesInput = await Promise.race([
        inputReadyP.then(() => true),
        session.exited.then(() => false),
        deadline(this.#opts.inputReadyTimeoutMs ?? 30_000).then(() => false),
      ]);
      if (!takesInput) {
        // Set by the exit handler meanwhile; TypeScript keeps the narrowing from the check above.
        const exit = session.exit as Session['exit'];
        throw new Error(
          exit
            ? `claude exited during start (code ${exit.exitCode})`
            : 'claude never became ready for input',
        );
      }
    } catch (err) {
      if (s) await this.#terminate(s);
      for (const f of files) removeSessionFile(f);
      await this.#hooks.unregister(reg.key);
      dropDir();
      throw err;
    }
    this.#sessions.set(handle.id, s);
    this.#emit(s, { t: 'status', state: 'idle' });
    return handle;
  }

  async send(h: SessionHandle, input: UserInput, opts: SendOptions = {}): Promise<void> {
    const s = this.#live(h);
    if (opts.model !== undefined) {
      throw new ProfileRefusedError('model', 'the PTY adapter chooses the model at launch');
    }
    if (opts.effort !== undefined) {
      throw new ProfileRefusedError('effort', 'the PTY adapter does not set an effort');
    }
    const text = withoutImagePaths(promptText(input.text));
    if (s.typing || s.state === 'running' || s.state === 'waiting_input') {
      s.queue.push(text);
      return;
    }
    await this.#type(s, text);
  }

  async interrupt(h: SessionHandle): Promise<InterruptResult> {
    const s = this.#live(h);
    s.queue.length = 0;
    if (s.ending) {
      // The turn already finished: no Esc for an idle interface. Its end is reported now.
      const { message } = s.ending;
      s.ending = undefined;
      s.epoch++;
      this.#usage(s);
      this.#turnEnded(s, 'idle', message);
      return {};
    }
    if (s.state !== 'running' && s.state !== 'waiting_input') return {};
    this.#cancelTurn(s);
    return {};
  }

  async respond(h: SessionHandle, requestId: string, decision: ApprovalDecision): Promise<void> {
    const s = this.#live(h);
    const p = s.approvals.get(requestId);
    if (!p) throw new Error(`no pending approval ${requestId}`);
    s.approvals.delete(requestId);
    if (decision.kind === 'allow_once' || decision.kind === 'allow_always') {
      p.reply(allowPermission());
      this.#setState(s, s.approvals.size > 0 ? 'waiting_input' : 'running');
      return;
    }
    if (p.toolUseId) this.#toolResult(s, p.toolUseId, false);
    if (decision.kind === 'cancel') {
      // Cancel the turn, not just the tool: a denial that interrupts (verified live, #15).
      p.reply(denyPermission('cancelled by Tacet', true));
      this.#cancelTurn(s, true);
      return;
    }
    p.reply(denyPermission('denied by Tacet'));
    this.#setState(s, s.approvals.size > 0 ? 'waiting_input' : 'running');
  }

  async close(h: SessionHandle): Promise<void> {
    const s = this.#sessions.get(h.id);
    if (!s || s.closing) return;
    s.closing = true;
    s.epoch++;
    s.queue.length = 0;
    clearTimeout(s.ackTimer);
    this.#releaseApprovals(s);
    await this.#terminate(s, true);
    // Claude Code has exited: its transcript is complete.
    this.#usage(s);
    for (const f of s.files) removeSessionFile(f);
    // A command Claude Code left running still holds some as mount points: they, the private temp
    // dir and its record (which names them) stay, tried again at this adapter's next start or
    // close, and by the sweep once this host is gone (#391).
    this.#held = releaseSessionResidue(
      [
        ...this.#held,
        { residue: s.placeholders, tmpDir: s.tmpDir, sandboxTmpDir: s.sandboxTmpDir },
      ],
      this.#opts.mountCheck,
      this.#mountsUnknown,
    );
    await this.#hooks.unregister(s.hookKey);
    this.#setState(s, 'done');
    s.events.end();
    s.screen.end();
    this.#sessions.delete(h.id);
  }

  events(h: SessionHandle): AsyncIterable<AgentEvent> {
    const s = this.#sessions.get(h.id);
    if (!s) throw new Error(`unknown session ${h.id}`);
    return s.events;
  }

  status(h: SessionHandle): SessionState {
    return this.#sessions.get(h.id)?.state ?? 'done';
  }

  async discard(vendorSessionId: string, cwd: string): Promise<void> {
    if (!UUID.test(vendorSessionId)) throw new Error('a PTY session is named by its UUID');
    for (const s of this.#sessions.values()) {
      if (s.handle.vendorSessionId === vendorSessionId) {
        throw new Error(`PTY session ${vendorSessionId} is still open`);
      }
    }
    const base = this.#opts.baseEnv ?? process.env;
    removeClaudeConfigDir(this.#configRoot(cwd, base.HOME ?? homedir()), vendorSessionId);
  }

  terminal(h: SessionHandle): AgentTerminal {
    const s = this.#sessions.get(h.id);
    if (!s) throw new Error(`unknown session ${h.id}`);
    return s.screen;
  }

  // ---- internals -------------------------------------------------------------------------

  /** Where the sessions' Claude config directories live: `<repo state dir>/claude-pty`. */
  #configRoot(cwd: string, home: string): string {
    return join(
      repoStateDir(
        this.#opts.repoRoot ?? repoOf(cwd),
        this.#opts.stateDir ?? defaultStateDir(home),
      ),
      'claude-pty',
    );
  }

  /**
   * Type a prompt as one bracketed paste and submit it. `UserPromptSubmit` acknowledges it; if it
   * does not come in time, something in the terminal holds the prompt up.
   */
  async #type(s: Session, text: string): Promise<void> {
    s.typing = true;
    const epoch = s.epoch;
    // Cancelled or closed meanwhile: the prompt is not typed, or not submitted.
    const gone = () => s.epoch !== epoch || s.ended || s.closing;
    this.#setState(s, 'running');
    try {
      // After a cancel, the interface takes input again only once it has drawn the interruption:
      // a prompt typed at once was dropped (seen live under load), and a key right after Esc
      // reads as Alt+key. So wait a moment, and until the terminal is quiet.
      const until = Date.now() + 5000;
      while (
        Date.now() < until &&
        (Date.now() - s.cancelledAt < 500 || Date.now() - s.lastOutputAt < 300)
      ) {
        await sleep(50);
        if (gone()) return;
      }
      if (gone()) return;
      // The same text as a cancelled prompt whose submit has not arrived yet: wait (bounded) for
      // it, so that late submit is not taken for this one (#190).
      const late = Date.now() + Math.min(this.#opts.ackTimeoutMs ?? 15_000, 3000);
      while (
        s.cancelledUnacked &&
        s.cancelledPrompt !== undefined &&
        samePrompt(text, s.cancelledPrompt) &&
        Date.now() < late
      ) {
        await sleep(50);
        if (gone()) return;
      }
      if (gone()) return;
      s.cancelledUnacked = false;
      const before = s.promptId;
      s.typedPrompt = text;
      // Paste and Enter in one write (verified live): no moment where a cancel could leave a
      // prompt typed but not submitted.
      s.pty.write(`${PASTE_START}${text}${PASTE_END}\r`);
      clearTimeout(s.ackTimer);
      s.ackTimer = setTimeout(() => {
        if (s.promptId === before && s.state === 'running' && !s.ended && !s.closing) {
          this.#setState(s, 'waiting_input', 'the prompt was not taken; check the terminal');
        }
      }, this.#opts.ackTimeoutMs ?? 15_000);
      s.ackTimer.unref();
    } finally {
      s.typing = false;
    }
  }

  /**
   * End the turn in progress. An open permission is denied with `interrupt` (verified live: the
   * turn stops, no `Stop` follows); otherwise Esc, which Claude Code also ends with no `Stop`. So
   * the adapter reports `cancelled` itself, and hooks of that turn arriving later are dropped.
   */
  #cancelTurn(s: Session, interruptedByDenial = false): void {
    s.queue.length = 0;
    s.epoch++;
    if (s.promptId !== undefined) this.#stale(s, s.promptId);
    if (s.join) this.#stale(s, s.join.id);
    s.promptId = undefined;
    s.join = undefined;
    // Typed but not acknowledged yet: the turn is this prompt, whatever prompt_id it gets. A
    // cancel while nothing was typed (the wait after an earlier Esc) keeps the earlier one.
    const text = s.typedPrompt ?? s.currentPrompt;
    if (text !== undefined) {
      s.cancelledPrompt = text;
      s.cancelledUnacked = s.typedPrompt !== undefined;
    }
    s.typedPrompt = undefined;
    s.currentPrompt = undefined;
    if (interruptedByDenial || s.approvals.size > 0) {
      for (const p of s.approvals.values()) {
        if (p.toolUseId) this.#toolResult(s, p.toolUseId, false);
        p.reply(denyPermission('cancelled by Tacet', true));
      }
      s.approvals.clear();
    } else {
      s.pty.write(ESC);
    }
    s.cancelledAt = Date.now();
    // Tool calls of the cancelled turn end here: no result follows for them.
    for (const t of s.openTools) this.#toolResult(s, t.id, false);
    s.openTools = [];
    clearTimeout(s.ackTimer);
    this.#setState(s, 'cancelled');
  }

  #onHook(
    s: Session,
    body: HookBody,
    reply: (out?: object) => void,
    onAbort: (fn: () => void) => void,
  ): void {
    const ev: ClaudeHook | undefined = parseClaudeHook(body);
    // The token says which session this is; a body naming another session is not ours.
    if (!ev || (ev.session_id !== undefined && ev.session_id !== s.handle.vendorSessionId)) {
      reply();
      return;
    }
    if (s.ended || s.closing) {
      reply();
      return;
    }
    // Before a new turn, whatever the last one left unread.
    if (ev.hook_event_name === 'UserPromptSubmit') this.#usage(s);
    const promptId = typeof body.prompt_id === 'string' ? body.prompt_id : undefined;
    const turnHook =
      ev.hook_event_name !== 'SessionStart' && ev.hook_event_name !== 'UserPromptSubmit';
    // After a prompt joined a running turn, and that turn's Stop came, the next new prompt_id is
    // the prompt's own turn (#190). A subagent's hooks (`agent_id`) never decide it.
    if (
      turnHook &&
      s.join?.stage === 'armed' &&
      promptId !== undefined &&
      !s.staleIds.has(promptId) &&
      body.agent_id === undefined
    ) {
      s.promptId = promptId;
      s.join = undefined;
      clearTimeout(s.ackTimer);
      // Reported as not taken while it waited: it was, after all.
      if (s.state === 'waiting_input' && s.approvals.size === 0) this.#setState(s, 'running');
    }
    // A turn-scoped hook from another turn than the one in progress (e.g. an interrupted one
    // whose events arrive late) changes nothing. A hook with an id while no turn of Tacet's owns
    // one (a prompt typed but not acknowledged, or the wait after a cancel) is an earlier turn's.
    const stale =
      turnHook &&
      (s.state === 'cancelled' ||
        (promptId !== undefined && s.staleIds.has(promptId)) ||
        (promptId !== undefined && s.promptId !== undefined && promptId !== s.promptId) ||
        (promptId !== undefined && s.promptId === undefined));
    if (stale && promptId !== undefined && s.promptId === undefined) {
      // The joined turn's own end: from now on the next new id is the joined prompt's turn.
      if (
        s.join?.stage === 'awaitStop' &&
        promptId === s.join.id &&
        (ev.hook_event_name === 'Stop' || ev.hook_event_name === 'StopFailure')
      ) {
        s.join.stage = 'armed';
        // If the prompt's own turn never shows, it waits in the terminal.
        clearTimeout(s.ackTimer);
        s.ackTimer = setTimeout(() => {
          if (s.join && s.state === 'running' && !s.ended && !s.closing) {
            this.#setState(s, 'waiting_input', 'the prompt was not taken; check the terminal');
          }
        }, this.#opts.ackTimeoutMs ?? 15_000);
        s.ackTimer.unref();
      } else if (promptId !== s.join?.id) {
        this.#stale(s, promptId);
      }
    }
    if (stale) {
      // A cancelled or stale turn's calls were made and billed too.
      if (ev.hook_event_name === 'Stop' || ev.hook_event_name === 'StopFailure') this.#usage(s);
      if (ev.hook_event_name === 'PreToolUse')
        reply(preToolUseDecision(ev.tool_name, this.#tacetPrefix));
      else if (ev.hook_event_name === 'PermissionRequest') {
        reply(denyPermission('the turn was cancelled', true));
      } else reply();
      return;
    }
    switch (ev.hook_event_name) {
      case 'SessionStart':
        s.ready();
        reply();
        return;
      case 'UserPromptSubmit': {
        const text = typeof body.prompt === 'string' ? body.prompt : undefined;
        if (s.typedPrompt !== undefined && samePrompt(text, s.typedPrompt)) {
          s.typedPrompt = undefined;
          s.currentPrompt = text;
          clearTimeout(s.ackTimer);
          if (promptId !== undefined && s.staleIds.has(promptId)) {
            // Claude Code 2.1.319 (observed live, #190): a prompt submitted while a turn still
            // runs (its Esc did not take) joins it. This hook carries the running turn's
            // prompt_id, that turn's Stop follows with its own reply, and the prompt then runs
            // under a new prompt_id that no UserPromptSubmit announces.
            s.promptId = undefined;
            s.join = { id: promptId, stage: 'awaitStop' };
            // The joined turn may run for long; the wait for the prompt's own turn starts when
            // that turn has ended.
            clearTimeout(s.ackTimer);
          } else {
            s.promptId = promptId;
            s.join = undefined;
            s.cancelledPrompt = undefined;
          }
          if (s.state !== 'running') this.#setState(s, 'running');
          reply();
          return;
        }
        // A cancelled prompt's own submit (its Enter beat the cancel, or its hook arrived after
        // it) is not a new turn, and its later hooks are stale.
        const cancelledText =
          s.cancelledPrompt !== undefined && samePrompt(text, s.cancelledPrompt);
        if ((promptId !== undefined && s.staleIds.has(promptId)) || cancelledText) {
          if (promptId !== undefined) this.#stale(s, promptId);
          if (cancelledText) s.cancelledUnacked = false;
          reply();
          return;
        }
        // Not recognisably Tacet's prompt (e.g. a binary that sends no `prompt`): by id only.
        s.typedPrompt = undefined;
        s.promptId = promptId;
        s.currentPrompt = text;
        s.join = undefined;
        clearTimeout(s.ackTimer);
        if (s.state !== 'running') this.#setState(s, 'running');
        reply();
        return;
      }
      case 'PreToolUse':
        s.openTools.push({
          id: ev.tool_use_id,
          name: ev.tool_name,
          input: stableJson(ev.tool_input),
        });
        this.#emit(s, {
          t: 'tool.call',
          id: ev.tool_use_id,
          name: ev.tool_name,
          input: ev.tool_input ?? {},
        });
        reply(preToolUseDecision(ev.tool_name, this.#tacetPrefix));
        return;
      case 'PostToolUse':
      case 'PostToolUseFailure':
        this.#toolResult(s, ev.tool_use_id, ev.hook_event_name === 'PostToolUse');
        reply();
        return;
      case 'PermissionRequest': {
        const id = `perm-${randomUUID()}`;
        // The oldest open call with this tool and input; none if nothing matches.
        const input = stableJson(ev.tool_input);
        const tool = s.openTools.find((t) => t.name === ev.tool_name && t.input === input);
        s.approvals.set(id, { reply, toolUseId: tool?.id });
        onAbort(() => {
          // Claude Code stopped waiting (timeout): its own dialog is up in the terminal.
          if (s.approvals.delete(id) && !s.ended && !s.closing) {
            this.#setState(s, 'waiting_input', 'a permission dialog waits in the terminal');
          }
        });
        this.#emit(s, {
          t: 'approval.request',
          id,
          // Scrubbed before it is cut short, so no secret is left half there.
          summary: `${ev.tool_name}: ${summarize(scrubLiterals(redactSecrets(ev.tool_input), s.secrets))}`,
          toolName: ev.tool_name,
          options: ['allow_once', 'reject', 'cancel'],
          ...(ev.tool_input !== undefined ? { requestedGrant: { input: ev.tool_input } } : {}),
        });
        this.#setState(s, 'waiting_input');
        return;
      }
      case 'Notification':
        // A dialog Tacet did not answer (e.g. a permission whose hook timed out).
        if (ev.notification_type === 'permission_prompt' && s.approvals.size === 0) {
          this.#setState(s, 'waiting_input', 'a permission dialog waits in the terminal');
        }
        reply();
        return;
      case 'Stop': {
        if (ev.last_assistant_message) {
          this.#emit(s, { t: 'message.delta', text: ev.last_assistant_message });
        }
        const message = ev.background_tasks?.length ? 'background tasks still running' : undefined;
        reply();
        void this.#endTurnAfterUsage(s, message);
        return;
      }
      case 'StopFailure':
        // A failed call leaves no usage to wait for (a placeholder line at most).
        this.#usage(s);
        this.#turnEnded(s, 'idle', 'the turn failed');
        reply();
        return;
    }
  }

  /**
   * Usage for the model calls the transcript gained since the last read (#255): one event per
   * call, as the SDK adapter emits them. The context gauge follows the main conversation only;
   * a subagent's call has its own context.
   */
  #usage(s: Session): boolean {
    let calls: TranscriptCall[];
    try {
      calls = s.transcript.read();
    } catch {
      return false;
    }
    for (const c of calls) {
      const max = s.contextMax(c.model);
      this.#emit(s, {
        t: 'usage',
        inputTokens: c.inputTokens,
        outputTokens: c.outputTokens,
        ...(c.cacheReadTokens > 0 ? { cacheReadTokens: c.cacheReadTokens } : {}),
        ...(c.cacheWriteTokens > 0 ? { cacheWriteTokens: c.cacheWriteTokens } : {}),
        ...(c.cacheWrite1hTokens > 0 ? { cacheWrite1hTokens: c.cacheWrite1hTokens } : {}),
        ...(max !== undefined ? { contextUsed: c.contextUsed, contextMax: max } : {}),
        ...(c.model !== undefined ? { model: c.model } : {}),
        source: 'reported',
      });
    }
    return calls.length > 0;
  }

  /**
   * A turn ended (`Stop`): report its usage, then its end. Claude Code 2.1.319 writes the turn's
   * last call to the transcript only after the hook has returned (seen live: about 25 ms later),
   * so once the transcript exists the end waits, up to a second, for a call it had not reported.
   * A cancel or close meanwhile ends the wait; the next prompt and the session's end read
   * whatever was still unread.
   */
  async #endTurnAfterUsage(s: Session, message: string | undefined): Promise<void> {
    const epoch = s.epoch;
    this.#usage(s);
    if (s.transcript.found) {
      s.ending = { message };
      // A turn whose last call was written before its Stop gains nothing here: it waits the
      // whole time. Live, the last call came after the hook every time.
      const until = Date.now() + (this.#opts.usageWaitMs ?? 1000);
      while (Date.now() < until) {
        await sleep(20);
        // Ended meanwhile (interrupt, close, exit): whoever did it reported the end.
        if (s.epoch !== epoch || s.ended || s.closing) return;
        if (this.#usage(s)) break;
      }
      s.ending = undefined;
    }
    this.#turnEnded(s, 'idle', message);
  }

  /** Mark a turn's id stale; the set keeps the latest few. */
  #stale(s: Session, id: string): void {
    s.staleIds.add(id);
    if (s.staleIds.size > 32) {
      const oldest = s.staleIds.values().next().value;
      if (oldest !== undefined) s.staleIds.delete(oldest);
    }
  }

  get #tacetPrefix(): string {
    return `mcp__${this.#opts.tacetMcpServer ?? 'tacet'}__`;
  }

  /** One result per tool call, whichever reports it first (a denial, or the vendor's hook). */
  #toolResult(s: Session, id: string, ok: boolean): void {
    s.openTools = s.openTools.filter((t) => t.id !== id);
    if (s.finished.has(id)) return;
    s.finished.add(id);
    this.#emit(s, { t: 'tool.result', id, ok });
  }

  #turnEnded(s: Session, state: SessionState, message?: string): void {
    clearTimeout(s.ackTimer);
    s.openTools = [];
    this.#setState(s, state, message);
    // Never while a prompt is being typed: the queue drains after its turn.
    if (s.typing) return;
    const next = s.queue.shift();
    if (next !== undefined) void this.#type(s, next);
  }

  /** Let open permission requests go (the session is closing): answered with no decision. */
  #releaseApprovals(s: Session): void {
    for (const p of s.approvals.values()) p.reply();
    s.approvals.clear();
  }

  #onExit(s: Session): void {
    clearTimeout(s.ackTimer);
    if (s.closing || s.ended || !this.#sessions.has(s.handle.id)) return;
    s.ended = true;
    s.approvals.clear();
    this.#usage(s);
    this.#setState(s, 'error', `claude exited (code ${s.exit?.exitCode ?? 'unknown'})`);
    s.events.end();
    s.screen.end();
    for (const f of s.files) removeSessionFile(f);
    void this.#hooks.unregister(s.hookKey);
  }

  /**
   * End the session. With `graceful`, Claude Code is first asked to exit (Ctrl-D twice, as its
   * docs say): killed at once, it can lose the last turn's transcript, so the session cannot be
   * resumed (seen live: "No conversation found"). Then the process group, which node-pty makes
   * the child lead, gets SIGTERM, and SIGKILL if it stays: background processes of the Worker
   * end too.
   */
  async #terminate(s: Session, graceful = false): Promise<void> {
    if (graceful && !s.exit) {
      s.pty.write('\x04');
      await sleep(150);
      if (!s.exit) s.pty.write('\x04');
      await Promise.race([s.exited, deadline(this.#opts.exitTimeoutMs ?? 3000)]);
    }
    const signal = (sig: NodeJS.Signals) => {
      try {
        process.kill(-s.pty.pid, sig);
      } catch {
        if (s.exit) return;
        try {
          s.pty.kill(sig);
        } catch {
          // Gone.
        }
      }
    };
    signal('SIGTERM');
    if (s.exit) return;
    const timeout = this.#opts.killTimeoutMs ?? 5000;
    const gone = await Promise.race([
      s.exited.then(() => true),
      deadline(timeout).then(() => false),
    ]);
    if (!gone) {
      signal('SIGKILL');
      await Promise.race([s.exited, deadline(1000)]);
    }
  }

  /**
   * Every event leaves through here, scrubbed of known key formats and this session's secrets.
   * A reply arrives whole (from `Stop`), never in pieces, so it is scrubbed as one text: the
   * streaming scrubber would hold back a tail that looks like the start of a secret and so split
   * one reply into two deltas.
   */
  #emit(s: Session, e: AgentEvent): void {
    s.events.push(scrubLiterals(redactSecrets(e), s.secrets));
  }

  #setState(s: Session, state: SessionState, message?: string): void {
    s.state = state;
    this.#emit(s, { t: 'status', state, ...(message !== undefined ? { message } : {}) });
  }

  #live(h: SessionHandle): Session {
    const s = this.#sessions.get(h.id);
    if (!s || s.closing) throw new Error(`unknown or closed session ${h.id}`);
    if (s.ended) throw new Error(`session ${h.id} has ended (${s.state})`);
    return s;
  }
}

/**
 * Whether a `UserPromptSubmit` prompt is the text Tacet typed. Claude Code 2.1.319 (observed live,
 * #190) passes a single-line paste through as it is, but wraps a multi-line one in
 * `<pasted_content id="…">…</pasted_content id="…">` and expands tabs: so the wrapper is removed
 * and whitespace runs compare equal.
 */
export function samePrompt(hook: string | undefined, typed: string): boolean {
  if (hook === undefined) return false;
  return promptKey(hook) === promptKey(typed);
}

function promptKey(text: string): string {
  const wrapped =
    /^\s*<pasted_content id="([^"]*)">\n([\s\S]*)\n<\/pasted_content id="\1">\s*$/.exec(text);
  return (wrapped?.[2] ?? text).replace(/\s+/g, ' ').trim();
}

/** Claude Code 2.1.319's split of a pasted line: before a space and a path (`Mr`). */
const PASTE_SEGMENT = / (?=["']?(?:\/|[A-Za-z]:\\))/;
/** Its image-file test (`f4t`). */
const IMAGE_FILE = /\.(png|jpe?g|gif|webp)$/i;
/** A terminal focus report its paste reader takes off the end of a paste (`uEe`). */
const FOCUS_TAIL = /\[[IO]$/;

/**
 * Whether interactive Claude Code 2.1.319 would take a pasted line, or a part of it, for an image
 * file (#244): split before a space and a path, each part trimmed, unquoted (matching quotes)
 * and unescaped (backslash escapes) as its paste handler does, then tested against its image
 * extensions. Such a part is read when absolute (and permitted) and attached as an image, inside
 * the checkout or not; read or not, the Enter typed with the paste is dropped, so the prompt is
 * never submitted. It ignores the handler's one way out (a line of several parts that are not all
 * paths is kept as text), so it only ever says yes more often than Claude Code would read.
 */
export function claudeReadsImagePath(line: string): boolean {
  return line.split(PASTE_SEGMENT).some((part) => {
    let p = part.trim();
    if ((p.startsWith('"') && p.endsWith('"')) || (p.startsWith("'") && p.endsWith("'"))) {
      p = p.slice(1, -1);
    }
    const unescaped = p.replaceAll('\\\\', '\0').replace(/\\(.)/g, '$1').replaceAll('\0', '\\');
    return IMAGE_FILE.test(unescaped);
  });
}

/**
 * `text` with a suffix after each line Claude Code would take for an image path (#244), so it
 * keeps that line as text: its last part then ends in `.`, and a line of several parts holds one
 * that is no path (an unescaped space in it). That is ` .`, or ` . .` after a trailing backslash,
 * which would escape the first space. The last line is also tested without a focus report
 * (`[I`, `[O`), which Claude Code takes off the end of a paste before its test; a prompt ending in
 * one gets ` .` whatever it holds, so nothing is taken off (a paste of only `[I` would otherwise
 * read the clipboard's image on macOS and WSL). Verified live on Claude Code 2.1.319 (capability
 * matrix, "PTY: pasted image paths").
 */
export function withoutImagePaths(text: string): string {
  const lines = text.split('\n');
  return lines
    .map((line, i) => {
      const last = i === lines.length - 1;
      const image =
        claudeReadsImagePath(line) || (last && claudeReadsImagePath(line.replace(FOCUS_TAIL, '')));
      if (!image && !(last && FOCUS_TAIL.test(line))) return line;
      return line.endsWith('\\') ? `${line} . .` : `${line} .`;
    })
    .join('\n');
}

/**
 * The text to type for a prompt. Control characters would act as keys (Esc, Ctrl-C, Ctrl-D, the
 * end of the paste), so only newlines and tabs are kept. A prompt starting with `/` or `!` would
 * run a slash command or, without asking anyone, a shell command (verified live on 2.1.319: a
 * leading `!` runs it with no `UserPromptSubmit`, `PreToolUse` or `PermissionRequest`; a leading
 * space or zero-width character does not stop `/`), so it is refused.
 */
export function promptText(text: string): string {
  const clean = [...text.replace(/\r\n?/g, '\n')]
    .filter((c) => {
      const code = c.codePointAt(0) ?? 0;
      // C0 and C1 controls and DEL, except tab and newline.
      return c === '\t' || c === '\n' || !(code < 0x20 || (code >= 0x7f && code <= 0x9f));
    })
    .join('');
  const first = promptCommandPrefix(clean);
  if (first !== undefined) {
    throw new Error(
      `a PTY prompt must not start with "${first}": Claude Code would run it as a command`,
    );
  }
  if (clean.trim() === '') throw new Error('a PTY prompt must not be empty');
  return clean;
}

/** JSON with sorted keys, so equal tool inputs compare equal. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

/** A short, single-line description of a tool input for an approval summary. */
function summarize(input: unknown): string {
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>;
    for (const k of ['description', 'command', 'file_path', 'path', 'url']) {
      if (typeof o[k] === 'string') return (o[k] as string).slice(0, 200);
    }
  }
  return JSON.stringify(input ?? {}).slice(0, 200);
}
