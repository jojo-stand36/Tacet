import {
  existsSync,
  lstatSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { gitDirs, type SandboxResidue } from './placeholders.js';
import { CLAUDE_TMP_ENV, makeClaudeTmpdir, releaseClaudeTmpdir } from './private-tmp.js';

export { gitDirs };

/**
 * Narrowing Claude Code's sandbox write roots for a session that may run Bash (#393, owner
 * decision 2026-12-11; capability matrix row "Sandbox write roots under the scrub (#390)",
 * narrowing (e), checked on Claude Code 2.1.319).
 *
 * Under `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` on Linux the scrub's own sandbox config adds `/home`,
 * `/root`, `/tmp`, `/var`, `/opt`, `/run` and `/mnt` as write roots, and settings can only add to
 * them. Two settings narrow what a sandboxed command reaches:
 *
 * - `permissions.blockReadsOutsideWorkingDirectories`: Claude Code then read-denies `~/`, `/home/`,
 *   `/root/`, `/mnt/`, `/media/`, `/run/media/` and `/srv/` for sandboxed commands (a fresh tmpfs
 *   each command, so a write there is lost) and re-opens the working directories, the global git
 *   config, its temp dirs and its own config folders. It also makes the file tools (Read, Grep,
 *   Glob) refuse paths outside the working directories.
 * - `sandbox.filesystem.denyWrite` of the other scrub roots (`/tmp`, `/var`, `/opt`, `/mnt`,
 *   `/root`, `/run`), which the read block leaves writable. A deny that covers a write root makes
 *   the whole root read-only, so a root that holds HOME, the checkout, the repo's git dirs or the
 *   sandbox's temp dir is denied entry by entry instead (`homeDenies`, named in a warning; a
 *   sticky one like `/tmp` is left whole), and one that is such a path itself (`HOME=/root`) is
 *   left whole (warned of too): that temp dir is therefore made in HOME, not in `/tmp`
 *   (`sessionSandbox`). HOME because the sandbox makes mount points for HOME's missing dotfiles,
 *   which bubblewrap can't make in a read-only HOME: with `HOME=/root` denied, every command
 *   failed live ("bwrap: Can't create file at /root/.bash_login: Read-only file system", #398).
 *
 * `sandbox.filesystem.allowRead` re-opens, read-only, the toolchains on the Worker's `PATH` that
 * the read block hides (`toolchainReads`).
 *
 * `/home` is the one root the read block does not close: Claude Code binds a write root that is a
 * read-denied dir back whole, so the user's files under `/home` outside HOME stay writable. A deny
 * of `/home` itself would make HOME's write roots read-only too: Claude Code 2.1.319 applies every
 * `denyWrite` as a `--ro-bind` after the write roots' `--bind`s, with no allow within a write deny
 * ("Write deny X covers allowed write path Y; Y will be read-only"). So `/home` is denied entry by
 * entry instead, keeping only the way to HOME and to the paths the session writes (`homeDenies`,
 * #398, owner decision 2026-12-11).
 */

/** The scrub's write roots other than `/home`, which the read block covers (#390). */
export const SCRUB_WRITE_ROOTS = ['/tmp', '/var', '/opt', '/mnt', '/root', '/run'] as const;

/** The scrub's write root that holds the users' homes, denied entry by entry (#398). */
export const HOME_ROOT = '/home';

/**
 * The most `denyWrite` entries a session's entry-by-entry denies may add (#398). Claude Code
 * 2.1.319 refuses to wrap a command whose bubblewrap arguments pass 9,000 (`too_many_arguments`:
 * "Sandbox profile has N bwrap arguments and bwrap accepts at most 9000 (about 3000 mounts)"; each
 * deny path takes about three), so every command would fail. 1,000 entries leave about 6,000
 * arguments for Claude Code's own mounts (its built-in write protection for the repos in and below
 * the working directory, the read block's re-opens). `/home` is walked first, so the cap goes to
 * it before the other roots. A dir whose entries would pass what is left is left writable, with a
 * warning (`crowded`).
 */
export const ENTRY_DENY_MAX = 1000;

/**
 * The roots Claude Code 2.1.319's read block hides from sandboxed commands, besides HOME (its
 * `~/`): its list less the macOS ones (`/Users/`, `/Volumes/`), as this only runs on Linux.
 */
export const READ_BLOCK_ROOTS = ['/home', '/root', '/mnt', '/media', '/run/media', '/srv'] as const;

/** A path a session's commands must still write, and what it is: for a warning. */
export interface NeededPath {
  at: string;
  holds: string;
}

/** A dir left writable because its entries would pass the cap on entry denies (#398). */
export interface Crowded {
  dir: string;
  /** The deny entries it would have taken. */
  entries: number;
  /** What was left of `ENTRY_DENY_MAX` when it was reached. */
  left: number;
}

/** What a session that may run Bash gets (#393). */
export interface NarrowedSandbox {
  /** Claude Code settings: for the SDK's `settings` option or the `--settings` file. */
  settings: {
    permissions: { blockReadsOutsideWorkingDirectories: true };
    sandbox: { filesystem: { allowRead: string[]; denyWrite: string[] } };
  };
  /** Write roots left writable whole (a path the session writes is the root or above it). */
  kept: { root: string; holds: string }[];
  /**
   * Scrub roots other than `/home` that hold a path the session writes, denied entry by entry
   * (`homeDenies`) rather than whole: for a warning (#398).
   */
  entered?: { root: string; holds: string }[];
  /** `PATH` toolchain dirs not re-opened because they hold a needed path: for a warning. */
  dropped: { path: string; holds: string }[];
  /** Dirs entered that could not be listed, so stay writable: for a warning (#398). */
  unlisted?: string[];
  /**
   * Dirs entered with too many entries to deny (`ENTRY_DENY_MAX`), left writable (#398): each
   * with the number of deny entries it would have taken and how many were left of the cap.
   */
  crowded?: Crowded[];
  /** Sticky world-writable dirs entered (`/tmp`), whose entries come and go: left writable. */
  sticky?: string[];
}

/**
 * The narrowing for one session: `cwd` its checkout, `home` the HOME it runs with, `claudeTmp`
 * the dir Claude Code keeps its temp files in (the session's private temp dir, or the shared temp
 * dir when none could be made), `path` the Worker's `PATH`, and `env` for `CARGO_HOME` and
 * `RUSTUP_HOME`. `roots` and `homeRoot` are for tests (default `SCRUB_WRITE_ROOTS` and `/home`).
 * Linux only: undefined elsewhere (macOS is unverified, #390).
 */
export function narrowedSandbox(opts: {
  cwd: string;
  home: string | undefined;
  claudeTmp: string;
  path: string | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  roots?: readonly string[];
  homeRoot?: string;
}): NarrowedSandbox | undefined {
  if ((opts.platform ?? process.platform) !== 'linux') return undefined;
  const cwd = real(opts.cwd);
  const needed: NeededPath[] = [
    { at: cwd, holds: 'the checkout' },
    { at: real(opts.claudeTmp), holds: "the sandbox's temp dir" },
    ...gitDirs(cwd).map((at) => ({ at, holds: "the repo's git dir" })),
  ];
  // HOME too, for the roots alone: the sandbox makes mount points for HOME's missing dotfiles,
  // which bubblewrap can't make in a read-only HOME, so every command would fail (#398).
  const homeAt = opts.home !== undefined && isAbsolute(opts.home) ? real(opts.home) : undefined;
  const writes: NeededPath[] = [...(homeAt ? [{ at: homeAt, holds: 'HOME' }] : []), ...needed];
  const keep = writes.map((n) => n.at);
  const homeRoot = opts.homeRoot ?? HOME_ROOT;
  const denyWrite: string[] = [];
  const kept: NarrowedSandbox['kept'] = [];
  const entered: NonNullable<NarrowedSandbox['entered']> = [];
  const unlisted: string[] = [];
  const crowded: Crowded[] = [];
  const sticky: string[] = [];
  let budget = ENTRY_DENY_MAX;
  // `/home` first: its entries are the user's own files and other users' homes, so the cap on
  // entry denies goes to it before any other root a path the session writes lies in.
  for (const root of [homeRoot, ...(opts.roots ?? SCRUB_WRITE_ROOTS)]) {
    // A deny path that does not exist would become a mount point on the host.
    if (!isDir(root)) continue;
    const at = real(root);
    // A path the session writes that is the root or above it (`HOME=/root`, `HOME=/home`): any
    // deny in the root could cover it, and HOME can't be read-only (bubblewrap makes mount points
    // in it), so the root stays whole.
    const whole = writes.find((n) => within(at, n.at));
    if (whole) {
      kept.push({ root, holds: whole.holds });
      continue;
    }
    // Otherwise the root itself, or, where it holds such a path, its other entries (#398).
    const r = homeDenies({ root, keep, max: budget });
    // A root denied whole takes its one or two entries even with nothing left.
    budget = Math.max(0, budget - r.deny.length);
    // Each once: two roots can lead to the same dir (one a link into another).
    for (const d of r.deny) if (!denyWrite.includes(d)) denyWrite.push(d);
    for (const d of r.unlisted) if (!unlisted.includes(d)) unlisted.push(d);
    for (const c of r.crowded) if (!crowded.some((o) => o.dir === c.dir)) crowded.push(c);
    for (const d of r.sticky) if (!sticky.includes(d)) sticky.push(d);
    const holder = writes.find((n) => within(n.at, at));
    // `/home` holding HOME or the checkout is the usual case, documented, not warned of.
    if (
      holder &&
      root !== homeRoot &&
      !r.crowded.some((c) => c.dir === at) &&
      !r.sticky.includes(at)
    ) {
      entered.push({ root, holds: holder.holds });
    }
  }
  const reads = toolchainReads({
    cwd,
    home: opts.home,
    path: opts.path,
    ...(opts.env ? { env: opts.env } : {}),
    needed,
  });
  return {
    settings: {
      permissions: { blockReadsOutsideWorkingDirectories: true },
      sandbox: { filesystem: { allowRead: reads.allowRead, denyWrite } },
    },
    kept,
    dropped: reads.dropped,
    ...(entered.length > 0 ? { entered } : {}),
    ...(unlisted.length > 0 ? { unlisted } : {}),
    ...(crowded.length > 0 ? { crowded } : {}),
    ...(sticky.length > 0 ? { sticky } : {}),
  };
}

/**
 * The `denyWrite` entries that close `root` (`/home`, or another scrub root that holds a path the
 * session writes) to a session's sandboxed commands, but for the paths in `keep` (real paths:
 * HOME, the checkout, the repo's git dirs, the sandbox's temp dir), #398. No kept path under
 * `root`: `root` itself (both spellings through a link), so entries made later are covered too.
 * Otherwise each entry of `root` that is a kept path or lies in one is left alone, one that holds
 * a kept path is entered and judged the same way, and every other directory or regular file is
 * denied (as `<real root>/…`, and as `<root>/…` when the two differ): so HOME's siblings, other
 * users' homes and the user's own dirs outside HOME. Left writable:
 *
 * - a symlink: a write through it lands on its target, which is judged where it lies; but the
 *   link itself can be replaced where its dir is writable (`root` or a dir entered);
 * - anything else (a socket, a fifo), which Claude Code would bind and which holds no content;
 * - an entry made after the session starts, in `root` or in a dir entered, where file modes let
 *   the user make one (`/home` itself is usually root's, 0755);
 * - a dir entered itself, which can be renamed away (its denied entries go with it) and replaced
 *   by a new one where its parent is writable: Tacet does not pin the dirs on the way (Claude Code
 *   2.1.319 pinned them in the live run, as ancestors of its own mount points: ARCHITECTURE §6);
 * - a dir that can't be listed, returned in `unlisted` for a warning;
 * - a dir whose entries would take the total past `max` (default `ENTRY_DENY_MAX`), returned in
 *   `crowded` for a warning: Claude Code fails every command past its bubblewrap argument cap;
 * - a sticky world-writable dir (`/tmp`, `/var/tmp`), returned in `sticky` for a warning: anyone
 *   makes and removes entries there, and a deny of one that goes fails the command that races its
 *   removal (seen live: with entries of `/tmp` removed and remade in a loop, a Worker's Bash
 *   command never ran), while new entries could be made there anyway.
 *
 * Denied entry by entry though their entries come and go too: `/run` and `/run/user/<uid>`
 * (entered only when a path the session writes lies there: a temp dir or checkout under
 * `XDG_RUNTIME_DIR`, say). A command that races the removal of one of their entries can fail as in
 * a sticky dir: a residual risk, not seen live (#398).
 *
 * A deny path that does not exist would become a mount point on the host, so only entries seen to
 * exist are listed (one removed meanwhile gets an empty placeholder while each command runs, where
 * file modes let the sandbox make one, which Claude Code removes after the command).
 */
export function homeDenies(opts: { root: string; keep: readonly string[]; max?: number }): {
  deny: string[];
  unlisted: string[];
  crowded: Crowded[];
  sticky: string[];
} {
  const deny: string[] = [];
  const unlisted: string[] = [];
  const crowded: Crowded[] = [];
  const sticky: string[] = [];
  const out = () => ({ deny, unlisted, crowded, sticky });
  const max = Math.max(0, opts.max ?? ENTRY_DENY_MAX);
  if (!isDir(opts.root)) return out();
  const at = real(opts.root);
  const keep = opts.keep.map(real);
  const spell = (p: string): string[] =>
    at === resolve(opts.root) ? [p] : [p, join(resolve(opts.root), relative(at, p))];
  // A kept path at or above the root (HOME is `/home`, or `/`): nothing to deny.
  if (keep.some((k) => within(at, k))) return out();
  if (!keep.some((k) => within(k, at))) {
    deny.push(...spell(at));
    return out();
  }
  const walk = (dir: string): void => {
    if (isSticky(dir)) {
      sticky.push(dir);
      return;
    }
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      unlisted.push(dir);
      return;
    }
    const here: string[] = [];
    const enter: string[] = [];
    for (const name of names) {
      const p = join(dir, name);
      if (keep.some((k) => within(p, k))) continue;
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory() && keep.some((k) => within(k, p))) enter.push(p);
      else if (st.isDirectory() || st.isFile()) here.push(...spell(p));
    }
    // Too many to deny: the whole dir stays writable rather than every command failing. A dir
    // with nothing of its own to deny (only the way on) is never crowded, whatever is left.
    if (here.length > 0 && deny.length + here.length > max) {
      crowded.push({ dir, entries: here.length, left: max - deny.length });
      return;
    }
    deny.push(...here);
    for (const p of enter) walk(p);
  };
  walk(at);
  return out();
}

/** Whether `dir` is sticky and world-writable (`/tmp`): anyone's entries come and go there. */
function isSticky(dir: string): boolean {
  try {
    const { mode } = statSync(dir);
    return (mode & 0o1000) !== 0 && (mode & 0o002) !== 0;
  } catch {
    return false;
  }
}

/**
 * The toolchain directories on `path` that the read block hides, to re-open read-only:
 *
 * - each `PATH` entry;
 * - for an entry named `bin` or `shims` that exists, its parent (the toolchain's prefix:
 *   `~/.cargo`, `~/.nvm/versions/node/<v>`, `~/.pyenv`), but only a dot-folder directly in HOME
 *   (or in another hidden root) or anything deeper: `~/work/bin` re-opens itself, not all of
 *   `~/work`;
 * - for `~/.local/bin`, `~/.local/lib` instead of all of `~/.local` (pip's `--user` packages,
 *   not `~/.local/share`);
 * - for Cargo's `bin`, also rustup's home, which its proxies read.
 *
 * Each candidate is judged by its real path. It is dropped when it does not exist, lies inside the
 * checkout (already readable), is or contains a hidden root (HOME, a read-block root, or a direct
 * child of a read-block root, such as another user's `/home/<x>`: a link to `/` or to HOME
 * included), or contains a `needed` path (the checkout, the repo's git dirs, the sandbox's temp
 * dir), which a read-only re-open would make read-only: that one is returned in `dropped`, for a
 * warning. Otherwise each spelling (as written, and the real path) that the block hides is
 * re-opened.
 */
export function toolchainReads(opts: {
  cwd: string;
  home: string | undefined;
  path: string | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  needed?: readonly NeededPath[];
}): { allowRead: string[]; dropped: { path: string; holds: string }[] } {
  const env = opts.env ?? {};
  const cwd = real(opts.cwd);
  const homeAt = opts.home !== undefined && isAbsolute(opts.home) ? real(opts.home) : undefined;
  const blockRoots = [...new Set(READ_BLOCK_ROOTS.map(real))];
  const hidden = [...new Set([...(homeAt ? [homeAt] : []), ...blockRoots])];
  const needed = (opts.needed ?? []).map((n) => ({ at: real(n.at), holds: n.holds }));
  // HOME's own children are judged by the dot-folder rule instead, also when HOME is `/root`.
  const hiddenRoot = (p: string): boolean =>
    hidden.includes(p) || blockRoots.some((b) => b !== homeAt && dirname(p) === b);
  const hides = (p: string): boolean =>
    !hiddenRoot(p) && hidden.some((h) => h !== p && within(p, h));
  const out = new Set<string>();
  const dropped: { path: string; holds: string }[] = [];
  const add = (p: string, prefix: boolean): void => {
    const at = real(p);
    if (!isDir(at) || within(at, cwd)) return;
    // Never a whole hidden root, nor anything above one (a link to `/` or to HOME included).
    if (hiddenRoot(at) || hidden.some((h) => within(h, at))) return;
    const spellings = [...new Set([resolve(p), at])].filter(hides);
    // A prefix directly in a hidden root must be a dot-folder (a tool's), not `~/work`.
    if (prefix && spellings.some((s) => hiddenRoot(dirname(s)) && !basename(s).startsWith('.'))) {
      return;
    }
    if (spellings.length === 0) return;
    // A read-only re-open would make a path the session writes read-only.
    const holder = needed.find((n) => within(n.at, at));
    if (holder) {
      if (!dropped.some((d) => d.path === resolve(p))) {
        dropped.push({ path: resolve(p), holds: holder.holds });
      }
      return;
    }
    for (const s of spellings) out.add(s);
  };
  for (const entry of (opts.path ?? '').split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const dir = resolve(entry);
    add(dir, false);
    const name = basename(dir);
    if ((name !== 'bin' && name !== 'shims') || !isDir(dir)) continue;
    const prefix = dirname(dir);
    if (homeAt && real(prefix) === join(homeAt, '.local')) {
      add(join(prefix, 'lib'), false);
      continue;
    }
    add(prefix, true);
    const cargoHome = env.CARGO_HOME ?? (homeAt ? join(homeAt, '.cargo') : undefined);
    if (cargoHome && real(prefix) === real(cargoHome)) {
      const rustup = env.RUSTUP_HOME ?? (homeAt ? join(homeAt, '.rustup') : undefined);
      if (rustup) add(rustup, false);
    }
  }
  return { allowRead: [...out], dropped };
}

/** Whether `p` is `dir` or below it (both as given: compare real paths). */
function within(p: string, dir: string): boolean {
  const rel = relative(dir, p);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** `p` after symlinks, or as resolved when it does not exist. */
function real(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return existsSync(p) ? p : resolve(p);
  }
}

/**
 * Deep merge of Claude Code settings objects, `over` winning: plain objects merged key by key,
 * arrays joined (each value once), anything else replaced. For the `--settings` file, so that the
 * hook settings can never overwrite the narrowing's `permissions` or `sandbox` (#393).
 */
export function mergeSettings(
  base: Readonly<Record<string, unknown>>,
  over: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) {
    const b = out[k];
    if (isPlain(b) && isPlain(v)) out[k] = mergeSettings(b, v);
    else if (Array.isArray(b) && Array.isArray(v)) out[k] = [...new Set([...b, ...v])];
    else out[k] = v;
  }
  return out;
}

function isPlain(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Where a narrowed session's sandboxed commands keep toolchain caches, in the sandbox's temp dir
 * (#399): `<CLAUDE_CODE_TMPDIR>/claude-<uid>/tool-caches`. The read block puts HOME on a fresh
 * tmpfs for each command, so `~/.npm`, `~/.cache/pip` and pnpm's store under `~/.local/share`
 * start empty every time and an install downloads everything again (#393). The sandbox's temp
 * dir is one of the session's own private dirs (#326), a write root the block re-opens, kept for
 * the whole session and removed with the dir at close (or by the sweep after a crash, #391): so a
 * second install in the session reuses the first one's downloads, and no cache is shared with
 * another session, another repo or the user's own unsandboxed runs.
 */
export const TOOL_CACHES = 'tool-caches';

/**
 * Each variable that points a tool's cache into `TOOL_CACHES`, and its dir there (#399): npm's
 * `cache` (`npm_config_cache`, npm 11), pnpm 12's `storeDir` and `cacheDir` (checked on 12.18.0,
 * which reads only `pnpm_config_*`; 11 not checked; pnpm 10 reads `npm_config_store_dir` instead,
 * which npm 11 warns of on every command, so it is not set) and pip's `--cache-dir`
 * (`PIP_CACHE_DIR`).
 * Not `XDG_CACHE_HOME`: Claude Code 2.1.319's scrub removes it (and `CARGO_HOME`, the other
 * `XDG_*_HOME` dirs and `XDG_RUNTIME_DIR`) from its commands' environment, seen live.
 */
export const TOOL_CACHE_VARS: readonly (readonly [name: string, dir: string])[] = [
  ['npm_config_cache', 'npm'],
  ['pnpm_config_store_dir', 'pnpm-store'],
  ['pnpm_config_cache_dir', 'pnpm-cache'],
  ['PIP_CACHE_DIR', 'pip'],
];

/**
 * Settings a per-session store needs (#399): pnpm's virtual store in each project's own
 * `node_modules`, never the global one, which lives in the store and so would leave the checkout's
 * `node_modules` linking into a dir removed at close (`virtualStoreType`, which wins over
 * `enableGlobalVirtualStore`; pnpm 12.18.0 reads it from `pnpm_config_virtual_store_type`, over a
 * project's `pnpm-workspace.yaml`).
 */
export const TOOL_SETTING_VARS: readonly (readonly [name: string, value: string])[] = [
  ['pnpm_config_virtual_store_type', 'project'],
];

/**
 * What a narrowed session's sandboxed commands get through `CLAUDE_ENV_FILE`, which Claude Code
 * reads and runs before each Bash command in the command's own shell (#399): `sandboxTmp`, the
 * sandbox's temp dir (`<CLAUDE_CODE_TMPDIR>/claude-<uid>`, 0700, the user's), as
 * `XDG_RUNTIME_DIR`, each cache dir of `TOOL_CACHE_VARS` in it, and `TOOL_SETTING_VARS`.
 * `XDG_RUNTIME_DIR` because pnpm 12.8.2+ keeps its per-user locks there, else in `/tmp`, which the
 * narrowing makes read-only: every `pnpm install` failed live
 * (`ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`, "Read-only file system"), and the scrub removes the
 * user's own `XDG_RUNTIME_DIR` from commands, so they have none otherwise. Through the file, not
 * the session's environment, because the scrub removes `XDG_RUNTIME_DIR` from that, and so that
 * none of these reaches Claude Code itself, its hooks or its MCP servers.
 */
export function toolEnv(sandboxTmp: string): Record<string, string> {
  const env: Record<string, string> = { XDG_RUNTIME_DIR: sandboxTmp };
  for (const [name, dir] of TOOL_CACHE_VARS) env[name] = join(sandboxTmp, TOOL_CACHES, dir);
  for (const [name, value] of TOOL_SETTING_VARS) env[name] = value;
  return env;
}

/**
 * The other spelling of a variable a tool also reads (`NPM_CONFIG_CACHE` for `npm_config_cache`):
 * npm reads its prefix in any case, and pnpm 12.18.0 took `PNPM_CONFIG_STORE_DIR` over
 * `pnpm_config_store_dir` in either order, seen live.
 */
function otherSpelling(name: string): string | undefined {
  const upper = name.toUpperCase();
  return upper === name ? undefined : upper;
}

/**
 * A shell script that exports `vars`, each value single-quoted, after unsetting each one's other
 * spelling (for `CLAUDE_ENV_FILE`).
 */
export function exportScript(vars: Readonly<Record<string, string>>): string {
  const quote = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
  const others = Object.keys(vars).flatMap((k) => otherSpelling(k) ?? []);
  const lines = [
    ...(others.length > 0 ? [`unset ${others.join(' ')}`] : []),
    ...Object.entries(vars).map(([k, v]) => `export ${k}=${quote(v)}`),
  ];
  return `# Tacet: this session's toolchain caches, for its sandboxed commands (#399).\n${lines.join('\n')}\n`;
}

/** A sandboxed session's private temp dirs, and its narrowing when it may run Bash (#326, #393). */
export interface SessionSandbox {
  /** Its private temp dir (`TMPDIR`), in the temp dir; none when none could be made (warned). */
  tmpDir?: string;
  /**
   * For a session that may run Bash: a second private dir, in HOME, for `CLAUDE_CODE_TMPDIR`
   * only, which holds the sandbox's temp dir (`<dir>/claude-<uid>`) that its commands write.
   */
  sandboxTmpDir?: string;
  /**
   * `TMPDIR` and `CLAUDE_CODE_TMPDIR` for the session, from the dirs above; for a narrowed session,
   * also `CLAUDE_ENV_FILE`, naming the file that gives its sandboxed commands their toolchain
   * caches (`toolEnv`, #399).
   */
  env: Record<string, string>;
  /** Claude Code settings that narrow its write roots: only for a session that may run Bash. */
  settings?: NarrowedSandbox['settings'];
  /** Risks to tell the user of (`onWarning`). */
  warnings: string[];
}

/**
 * Set up the sandbox side of one session under the scrub: its private temp dir (#326) and, when
 * `bash` (the session may run Bash), the narrowing (#393).
 *
 * Every session gets a private `tacet-c-XXXXXX` in `root` (default the temp dir) for `TMPDIR`
 * and, unless narrowed, `CLAUDE_CODE_TMPDIR` too. A narrowed session's commands may not write
 * `/tmp`, so the sandbox's temp dir, which they write, must be elsewhere: `CLAUDE_CODE_TMPDIR` is a
 * second private dir, `.tacet-c-XXXXXX` in `home`. `TMPDIR` stays in the temp dir because Claude
 * Code puts its network proxy's sockets in `os.tmpdir()`, which commands must reach and the read
 * block hides in HOME (seen live on 2.1.319). When the dir in HOME can't be made or is too long,
 * the sandbox's temp dir stays under the temp dir and that root stays writable (`/tmp`, sticky,
 * whole; another only entry by entry), with a warning. HOME (by its real path) stays writable
 * wherever it is, since bubblewrap makes mount points in it (#398): a scrub root that is HOME
 * (`/root`) is kept whole, one that holds it (a HOME under `/var`) is denied entry by entry, so
 * the dir is made in HOME there too and the temp root is denied. `env` is the session's
 * environment so far (`PATH`, `TMPDIR`). The first dir made carries `residue` in its owner record,
 * for the crash sweep (#391). `roots` and `homeRoot` are for tests (default `SCRUB_WRITE_ROOTS` and
 * `/home`). A narrowed session also gets its toolchain caches in the sandbox's temp dir, through
 * a file beside its private dir (`<dir>.env`) that `CLAUDE_ENV_FILE` names and its commands may
 * not write (`toolEnv`, #399); with a caller's own `CLAUDE_ENV_FILE`, no private dir, or the file
 * not written, none, with a warning. If anything throws after a dir is made, the dirs are
 * released first.
 */
export function sessionSandbox(opts: {
  bash: boolean;
  cwd: string;
  home: string | undefined;
  env: Readonly<Record<string, string | undefined>>;
  root?: string | undefined;
  residue?: SandboxResidue | undefined;
  platform?: NodeJS.Platform;
  roots?: readonly string[];
  homeRoot?: string;
}): SessionSandbox {
  const platform = opts.platform ?? process.platform;
  const roots = opts.roots ?? SCRUB_WRITE_ROOTS;
  const warnings: string[] = [];
  const made = makeClaudeTmpdir(opts.root, platform, opts.residue);
  if (made.warning) warnings.push(made.warning);
  const tmpDir = made.dir;
  let sandboxTmpDir: string | undefined;
  try {
    if (opts.bash && platform === 'linux') {
      const at = opts.home !== undefined && isAbsolute(opts.home) ? opts.home : undefined;
      let inHome: { dir?: string; warning?: string } = {
        warning: 'the session has no HOME for a private Claude temp dir (#393)',
      };
      if (at !== undefined) {
        try {
          inHome = makeClaudeTmpdir(at, platform, tmpDir ? undefined : opts.residue, true);
        } catch (err) {
          inHome = {
            warning: `can't make a private Claude temp dir in ${at}: ${(err as Error).message} (#393)`,
          };
        }
      }
      if (inHome.warning) warnings.push(inHome.warning);
      sandboxTmpDir = inHome.dir;
    }
    const env: Record<string, string> = {};
    if (tmpDir) env.TMPDIR = tmpDir;
    const claudeDir = sandboxTmpDir ?? tmpDir;
    if (claudeDir) env.CLAUDE_CODE_TMPDIR = claudeDir;
    const out: SessionSandbox = {
      env,
      warnings,
      ...(tmpDir ? { tmpDir } : {}),
      ...(sandboxTmpDir ? { sandboxTmpDir } : {}),
    };
    if (!opts.bash) return out;
    const narrowed = narrowedSandbox({
      cwd: opts.cwd,
      home: opts.home,
      // Where the sandbox's temp dir is: under `CLAUDE_CODE_TMPDIR`, else Claude Code's temp dir.
      claudeTmp: claudeDir ?? opts.env.TMPDIR ?? tmpdir(),
      path: opts.env.PATH,
      env: opts.env,
      platform,
      roots,
      ...(opts.homeRoot !== undefined ? { homeRoot: opts.homeRoot } : {}),
    });
    if (!narrowed) return out;
    for (const k of narrowed.kept) {
      warnings.push(
        `this session's sandboxed commands can still write anywhere in ${k.root}: it holds ${k.holds}, which a write deny would make read-only (#393)`,
      );
    }
    for (const k of narrowed.entered ?? []) {
      warnings.push(
        `this session's sandboxed commands can still make new entries in ${k.root}, and in the dirs there on the way to ${k.holds}, and may rename those dirs: it holds ${k.holds}, so only its other entries are denied (#398)`,
      );
    }
    for (const c of narrowed.crowded ?? []) {
      warnings.push(
        `this session's sandboxed commands can still write anywhere in ${c.dir}: denying its entries one by one would take ${c.entries} write denies, and only ${c.left} of the ${ENTRY_DENY_MAX} a session may add (ENTRY_DENY_MAX, within Claude Code's limit on sandbox mounts) were left; with fewer entries there it would be closed (#398)`,
      );
    }
    for (const d of narrowed.sticky ?? []) {
      warnings.push(
        `this session's sandboxed commands can still write anywhere in ${d}: anyone may make and remove entries there, so they are not denied one by one (a command would fail as one goes); to have it closed, move the checkout and the temp dir (and HOME, if it is there) out of ${d} (#398)`,
      );
    }
    for (const d of narrowed.unlisted ?? []) {
      warnings.push(
        `this session's sandboxed commands can still write in ${d}: it can't be listed, so its entries can't be denied one by one (#398)`,
      );
    }
    for (const d of narrowed.dropped) {
      warnings.push(
        `${d.path} (a toolchain dir from PATH) is not re-opened for this session's sandboxed commands: it holds ${d.holds}, which a read-only re-open would make read-only (#393)`,
      );
    }
    // Toolchain caches that last the session, in the sandbox's temp dir (#399).
    if (claudeDir === undefined) {
      warnings.push(
        "this session's sandboxed commands keep no toolchain caches (npm, pnpm, pip) from one command to the next: it has no private temp dir to keep them in (#399)",
      );
    } else if (opts.env.CLAUDE_ENV_FILE) {
      warnings.push(
        "this session's sandboxed commands keep no toolchain caches (npm, pnpm, pip) from one command to the next, and pnpm 12.8.2+ can't install: CLAUDE_ENV_FILE is already set, and Tacet gives them their cache dirs through it (#399)",
      );
    } else {
      const vars = toolEnv(join(claudeDir, `claude-${process.getuid?.() ?? 0}`));
      for (const name of [...TOOL_CACHE_VARS, ...TOOL_SETTING_VARS].map(([n]) => n)) {
        for (const as of [name, otherSpelling(name)]) {
          const was = as === undefined ? undefined : opts.env[as];
          if (was !== undefined && was !== vars[name]) {
            warnings.push(
              `this session's sandboxed commands get ${name} set by Tacet, not the ${as} in its environment: their caches are the session's own (#399)`,
            );
          }
        }
      }
      // Beside the private dir, not in it: the commands write in the dir where it lies in a root
      // left writable (the temp root, when HOME had no room; HOME=/root), and could rename it away
      // and plant another. A write deny makes this file a mount point, which they can neither
      // write, rename nor remove; it goes with the dir (`releaseClaudeTmpdir`, the sweep).
      const file = `${claudeDir}${CLAUDE_TMP_ENV}`;
      try {
        writeFileSync(file, exportScript(vars), { mode: 0o600, flag: 'wx' });
        env.CLAUDE_ENV_FILE = file;
        // By its real path, as every other deny (a temp root reached through a link, macOS's /tmp).
        narrowed.settings.sandbox.filesystem.denyWrite.push(real(file));
      } catch (err) {
        // Only a file this wrote part of: the name is the fresh dir's, so none was there.
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(file, { force: true });
        warnings.push(
          `this session's sandboxed commands keep no toolchain caches (npm, pnpm, pip) from one command to the next, and pnpm 12.8.2+ can't install: can't write ${file}: ${(err as Error).message} (#399)`,
        );
      }
    }
    return { ...out, settings: narrowed.settings };
  } catch (err) {
    if (tmpDir) releaseClaudeTmpdir(tmpDir);
    if (sandboxTmpDir) releaseClaudeTmpdir(sandboxTmpDir);
    throw err;
  }
}
