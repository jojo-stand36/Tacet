import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { SandboxResidue } from './placeholders.js';
import { makeClaudeTmpdir, releaseClaudeTmpdir } from './private-tmp.js';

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
 *   the whole root read-only, so a root that holds the checkout, the repo's git dirs or the
 *   sandbox's temp dir is left out (and named in a warning): that temp dir is therefore made in
 *   HOME, not in `/tmp` (`sessionSandbox`).
 *
 * `sandbox.filesystem.allowRead` re-opens, read-only, the toolchains on the Worker's `PATH` that
 * the read block hides (`toolchainReads`).
 */

/** The scrub's write roots other than `/home`, which the read block covers (#390). */
export const SCRUB_WRITE_ROOTS = ['/tmp', '/var', '/opt', '/mnt', '/root', '/run'] as const;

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

/** What a session that may run Bash gets (#393). */
export interface NarrowedSandbox {
  /** Claude Code settings: for the SDK's `settings` option or the `--settings` file. */
  settings: {
    permissions: { blockReadsOutsideWorkingDirectories: true };
    sandbox: { filesystem: { allowRead: string[]; denyWrite: string[] } };
  };
  /** Scrub write roots left writable, each with why: for a warning. */
  kept: { root: string; holds: string }[];
  /** `PATH` toolchain dirs not re-opened because they hold a needed path: for a warning. */
  dropped: { path: string; holds: string }[];
}

/**
 * The narrowing for one session: `cwd` its checkout, `home` the HOME it runs with, `claudeTmp`
 * the dir Claude Code keeps its temp files in (the session's private temp dir, or the shared temp
 * dir when none could be made), `path` the Worker's `PATH`, and `env` for `CARGO_HOME` and
 * `RUSTUP_HOME`. `roots` is for tests (default `SCRUB_WRITE_ROOTS`). Linux only: undefined
 * elsewhere (macOS is unverified, #390).
 */
export function narrowedSandbox(opts: {
  cwd: string;
  home: string | undefined;
  claudeTmp: string;
  path: string | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
  roots?: readonly string[];
}): NarrowedSandbox | undefined {
  if ((opts.platform ?? process.platform) !== 'linux') return undefined;
  const cwd = real(opts.cwd);
  const needed: NeededPath[] = [
    { at: cwd, holds: 'the checkout' },
    { at: real(opts.claudeTmp), holds: "the sandbox's temp dir" },
    ...gitDirs(cwd).map((at) => ({ at, holds: "the repo's git dir" })),
  ];
  const denyWrite: string[] = [];
  const kept: NarrowedSandbox['kept'] = [];
  for (const root of opts.roots ?? SCRUB_WRITE_ROOTS) {
    // A deny path that does not exist would become a mount point on the host.
    if (!isDir(root)) continue;
    const spellings = [...new Set([root, real(root)])];
    const holder = needed.find((n) => spellings.some((s) => within(n.at, s)));
    if (holder) kept.push({ root, holds: holder.holds });
    else denyWrite.push(...spellings);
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
  };
}

/**
 * The git dirs of the checkout at `cwd` that lie outside it, by their real paths: where its `.git`
 * is a file (a linked worktree, a submodule, `--separate-git-dir`), the dir it names and that
 * dir's common dir (`commondir`: the repo's shared `.git`, wherever it is: a main checkout's, a
 * bare repo, a separate git dir); where `.git` is a link, where it points. Empty for a plain `.git`
 * dir (inside the checkout) or anything unreadable.
 */
export function gitDirs(cwd: string): string[] {
  const file = join(cwd, '.git');
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink()) return isDir(file) ? [realpathSync(file)] : [];
    if (!st.isFile() || st.size > 4096) return [];
    const m = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(file, 'utf8'));
    if (!m?.[1]) return [];
    const gitdir = realpathSync(resolve(cwd, m[1]));
    let common = gitdir;
    try {
      const named = readFileSync(join(gitdir, 'commondir'), 'utf8').trim();
      if (named) common = realpathSync(resolve(gitdir, named));
    } catch {
      // None: the dir named is its own common dir.
    }
    return [...new Set([gitdir, common])];
  } catch {
    return [];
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

/** A sandboxed session's private temp dirs, and its narrowing when it may run Bash (#326, #393). */
export interface SessionSandbox {
  /** Its private temp dir (`TMPDIR`), in the temp dir; none when none could be made (warned). */
  tmpDir?: string;
  /**
   * For a session that may run Bash: a second private dir, in HOME, for `CLAUDE_CODE_TMPDIR`
   * only, which holds the sandbox's temp dir (`<dir>/claude-<uid>`) that its commands write.
   */
  sandboxTmpDir?: string;
  /** `TMPDIR` and `CLAUDE_CODE_TMPDIR` for the session, from the dirs above. */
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
 * second private dir, `.tacet-c-XXXXXX` in `home`. `TMPDIR`
 * stays in the temp dir because Claude Code puts its network proxy's sockets in `os.tmpdir()`,
 * which commands must reach and the read block hides in HOME (seen live on 2.1.319). When the
 * dir in HOME can't be made or is too long, the sandbox's temp dir stays under the temp dir and
 * that root stays writable, with a warning. So too when HOME (by its real path) lies in a scrub
 * write root other than `/home` (`/root`, a HOME under `/var`): a dir there would keep that whole
 * root writable instead, and HOME may hold the user's other repos, so the temp root is the one
 * left writable. `env` is the session's environment so far (`PATH`, `TMPDIR`). The first dir made
 * carries `residue` in its owner record, for the crash sweep (#391). `roots` is for tests (default
 * `SCRUB_WRITE_ROOTS`). If anything throws after a dir is made, the dirs are released first.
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
      const homeRoot =
        at === undefined
          ? undefined
          : roots.find((r) => [r, real(r)].some((s) => within(real(at), s)));
      if (homeRoot !== undefined) {
        inHome = {
          warning: `HOME ${at} is in ${homeRoot}, which a private Claude temp dir in HOME would keep writable: the sandbox's temp dir stays in the temp dir, which stays writable instead (#393)`,
        };
      } else if (at !== undefined) {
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
    });
    if (!narrowed) return out;
    for (const k of narrowed.kept) {
      warnings.push(
        `this session's sandboxed commands can still write anywhere in ${k.root}: it holds ${k.holds}, which a write deny would make read-only (#393)`,
      );
    }
    for (const d of narrowed.dropped) {
      warnings.push(
        `${d.path} (a toolchain dir from PATH) is not re-opened for this session's sandboxed commands: it holds ${d.holds}, which a read-only re-open would make read-only (#393)`,
      );
    }
    return { ...out, settings: narrowed.settings };
  } catch (err) {
    if (tmpDir) releaseClaudeTmpdir(tmpDir);
    if (sandboxTmpDir) releaseClaudeTmpdir(sandboxTmpDir);
    throw err;
  }
}
