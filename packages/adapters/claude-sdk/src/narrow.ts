import { existsSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { mainCheckout, type SandboxResidue } from './placeholders.js';
import { makeClaudeTmpdir } from './private-tmp.js';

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
 *   the whole root read-only, so a root that holds the checkout, the main checkout's `.git` or
 *   the sandbox's temp dir is left out (and named in a warning): that temp dir is therefore made
 *   in HOME, not in `/tmp` (`sessionSandbox`).
 *
 * `sandbox.filesystem.allowRead` re-opens, read-only, the toolchains on the Worker's `PATH` that
 * the read block hides.
 */

/** The scrub's write roots other than `/home`, which the read block covers (#390). */
export const SCRUB_WRITE_ROOTS = ['/tmp', '/var', '/opt', '/mnt', '/root', '/run'] as const;

/**
 * The roots Claude Code 2.1.319's read block hides from sandboxed commands, besides HOME (its
 * `~/`): its list less the macOS ones (`/Users/`, `/Volumes/`), as this only runs on Linux.
 */
export const READ_BLOCK_ROOTS = ['/home', '/root', '/mnt', '/media', '/run/media', '/srv'] as const;

/** What a session that may run Bash gets (#393). */
export interface NarrowedSandbox {
  /** Claude Code settings: for the SDK's `settings` option or the `--settings` file. */
  settings: {
    permissions: { blockReadsOutsideWorkingDirectories: true };
    sandbox: { filesystem: { allowRead: string[]; denyWrite: string[] } };
  };
  /** Scrub write roots left writable, each with why: for a warning. */
  kept: { root: string; holds: string }[];
}

/**
 * The narrowing for one session: `cwd` its checkout, `home` the HOME it runs with, `claudeTmp`
 * the dir Claude Code keeps its temp files in (the session's private temp dir, or the shared temp
 * dir when none could be made), `path` the Worker's `PATH`, and `env` for `CARGO_HOME` and
 * `RUSTUP_HOME`. Linux only: undefined elsewhere (macOS is unverified, #390).
 */
export function narrowedSandbox(opts: {
  cwd: string;
  home: string | undefined;
  claudeTmp: string;
  path: string | undefined;
  env?: Readonly<Record<string, string | undefined>>;
  platform?: NodeJS.Platform;
}): NarrowedSandbox | undefined {
  if ((opts.platform ?? process.platform) !== 'linux') return undefined;
  const cwd = real(opts.cwd);
  const main = mainCheckout(cwd);
  const needed: { at: string; holds: string }[] = [
    { at: cwd, holds: 'the checkout' },
    { at: real(opts.claudeTmp), holds: "the sandbox's temp dir" },
    ...(main !== undefined ? [{ at: join(main, '.git'), holds: "the repo's .git" }] : []),
  ];
  const denyWrite: string[] = [];
  const kept: NarrowedSandbox['kept'] = [];
  for (const root of SCRUB_WRITE_ROOTS) {
    // A deny path that does not exist would become a mount point on the host.
    if (!isDir(root)) continue;
    const spellings = [...new Set([root, real(root)])];
    const holder = needed.find((n) => spellings.some((s) => within(n.at, s)));
    if (holder) kept.push({ root, holds: holder.holds });
    else denyWrite.push(...spellings);
  }
  return {
    settings: {
      permissions: { blockReadsOutsideWorkingDirectories: true },
      sandbox: {
        filesystem: { allowRead: toolchainReads(cwd, opts.home, opts.path, opts.env), denyWrite },
      },
    },
    kept,
  };
}

/**
 * The toolchain directories on `path` that the read block hides (under HOME or one of
 * `READ_BLOCK_ROOTS`), to re-open read-only: each such `PATH` entry, and, for one named `bin` or
 * `shims`, its parent (the toolchain's prefix: `~/.cargo`, `~/.nvm/versions/node/<v>`, `~/.pyenv`),
 * unless that is HOME or a hidden root itself; for `~/.local/bin`, `~/.local/lib` instead of all
 * of `~/.local` (pip's `--user` packages, not `~/.local/share`); for Cargo's `bin`, also rustup's
 * home, which its proxies read. Both spellings when a path runs through a link. Only paths that
 * exist; none inside the checkout (already readable).
 */
export function toolchainReads(
  cwd: string,
  home: string | undefined,
  path: string | undefined,
  env: Readonly<Record<string, string | undefined>> = {},
): string[] {
  const homeAt = home !== undefined && isAbsolute(home) ? real(home) : undefined;
  const hidden = [...(homeAt ? [homeAt] : []), ...READ_BLOCK_ROOTS.map(real)];
  const out = new Set<string>();
  const add = (p: string): void => {
    for (const s of new Set([resolve(p), real(p)])) {
      if (!isDir(s) || within(s, cwd)) continue;
      // Only what the block hides, and never a whole hidden root.
      if (!hidden.some((h) => within(s, h) && s !== h)) continue;
      out.add(s);
    }
  };
  for (const entry of (path ?? '').split(delimiter)) {
    if (!isAbsolute(entry)) continue;
    const dir = resolve(entry);
    add(dir);
    const name = basename(dir);
    if (name !== 'bin' && name !== 'shims') continue;
    const prefix = dirname(dir);
    if (homeAt && real(prefix) === join(homeAt, '.local')) {
      add(join(prefix, 'lib'));
      continue;
    }
    if (hidden.includes(real(prefix))) continue;
    add(prefix);
    const cargoHome = env.CARGO_HOME ?? (homeAt ? join(homeAt, '.cargo') : undefined);
    if (cargoHome && real(prefix) === real(cargoHome)) {
      const rustup = env.RUSTUP_HOME ?? (homeAt ? join(homeAt, '.rustup') : undefined);
      if (rustup) add(rustup);
    }
  }
  return [...out];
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
 * that root stays writable, with a warning. `env` is the session's environment so far (`PATH`,
 * `TMPDIR`). The first dir made carries `residue` in its owner record, for the crash sweep (#391).
 */
export function sessionSandbox(opts: {
  bash: boolean;
  cwd: string;
  home: string | undefined;
  env: Readonly<Record<string, string | undefined>>;
  root?: string | undefined;
  residue?: SandboxResidue | undefined;
  platform?: NodeJS.Platform;
}): SessionSandbox {
  const platform = opts.platform ?? process.platform;
  const warnings: string[] = [];
  const made = makeClaudeTmpdir(opts.root, platform, opts.residue);
  if (made.warning) warnings.push(made.warning);
  const tmpDir = made.dir;
  let sandboxTmpDir: string | undefined;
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
  });
  if (!narrowed) return out;
  for (const k of narrowed.kept) {
    warnings.push(
      `this session's sandboxed commands can still write anywhere in ${k.root}: it holds ${k.holds}, which a write deny would make read-only (#393)`,
    );
  }
  return { ...out, settings: narrowed.settings };
}
