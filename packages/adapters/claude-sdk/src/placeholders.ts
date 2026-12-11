import { randomBytes } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * Paths in a checkout that Claude Code's Linux sandbox (on with the scrub, #150) protects, and
 * where it leaves an empty placeholder (a 0-byte file or an empty directory) when the path was
 * missing: created as the session starts, tool call or not, and left after it ends (#263).
 * Observed live on Claude Code 2.1.319 with bubblewrap and socat; children before their parents.
 */
export const SANDBOX_PLACEHOLDERS: readonly string[] = [
  '.claude/agents',
  '.claude/commands',
  '.claude/.cc-writes',
  '.claude',
  'node_modules/.bin',
  'node_modules',
  '.env',
  '.env.local',
  '.env.development',
  '.env.development.local',
  '.env.production',
  '.env.production.local',
  '.env.test',
  '.env.test.local',
  '.gitmodules',
  '.npmrc',
  '.yarnrc',
  '.yarnrc.yml',
  'bunfig.toml',
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
];

/**
 * Paths in a checkout where the same sandbox's bubblewrap layer leaves an empty mount point (a
 * 0444 0-byte file) when Claude Code exits while a sandboxed command runs: bubblewrap turns each
 * missing write-denied path into one while a command runs, and Claude Code removes them after the
 * command, but not when it dies mid-command (SIGKILL, a crash, `process.exit`: "Leaving mount
 * points in place", #391). Taken from Claude Code 2.1.319's own lists (capability matrix row
 * "Sandbox temp dir and placeholders (#326)", 4(c)), less the paths already above: its
 * dangerous-files list for the cwd (`Owr`: `.gitconfig`, `.bashrc`, `.bash_profile`, `.zshrc`,
 * `.zprofile`, `.profile`, `.ripgreprc`, `.mcp.json`; `.gitmodules` is above) and dirs (`Mwr()`:
 * `.vscode`, `.idea`; `.claude/commands` and `.claude/agents` are above), and the scrub's
 * `nLs()` denies relative to the original cwd that its start-up does not create (`scripts`,
 * `.github`). All 12 were seen left by a SIGKILL mid-command in a linked worktree (#358, #391).
 */
export const SANDBOX_MOUNT_POINTS: readonly string[] = [
  '.bash_profile',
  '.bashrc',
  '.gitconfig',
  '.mcp.json',
  '.profile',
  '.ripgreprc',
  '.zprofile',
  '.zshrc',
  '.idea',
  '.vscode',
  '.github',
  'scripts',
];

/**
 * Everything the sandbox may leave in a checkout (#263, #391): its placeholders, children before
 * their parents, then its mount points. What the adapters remove at close, what the Mini-conductor's
 * crash sweep removes, and what Tacet's commit for a Worker leaves out (#260).
 */
export const CHECKOUT_RESIDUE: readonly string[] = [
  ...SANDBOX_PLACEHOLDERS,
  ...SANDBOX_MOUNT_POINTS,
];

/**
 * Paths in each ancestor of the cwd (below HOME, or below `/` for a cwd outside HOME) and in the
 * main checkout of a linked worktree where the sandbox leaves an empty mount point when Claude Code
 * dies mid-command (#391): Claude Code 2.1.319 write-denies, in every directory from the cwd up to
 * HOME and in the main checkout (the canonical git root), `.claude/{skills,commands,agents,hooks,
 * settings.json,settings.local.json,launch.json,workflows,routines,output-styles,
 * scheduled_tasks.json,loop.md}` and `.mcp.json` (the sandbox builder's per-directory lists), so
 * a missing `.claude` becomes an empty directory and, where `.claude` exists, each missing entry an
 * empty file (seen live, #391). `.claude/.cc-writes` is the empty directory Claude Code itself
 * makes in the main checkout's `.claude` (seen live after every session there, crash or not).
 * Children before their parents.
 */
export const ANCESTOR_PLACEHOLDERS: readonly string[] = [
  '.claude/agents',
  '.claude/commands',
  '.claude/hooks',
  '.claude/launch.json',
  '.claude/loop.md',
  '.claude/output-styles',
  '.claude/routines',
  '.claude/scheduled_tasks.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
  '.claude/skills',
  '.claude/workflows',
  '.claude/.cc-writes',
  '.claude',
  '.mcp.json',
];

/**
 * Paths in the user's `HOME` where the same sandbox leaves an empty placeholder (a file, or a
 * directory: `.claude/ssh`, `.config/{anthropic,gh,git,glab-cli,pip}`, `.pip`) when it was
 * missing (#263), observed live on Claude Code 2.1.319 with bubblewrap and socat (the dotfiles
 * its protected-path list names, which the bundled binary holds as `/.gitconfig` … `/.yarnrc.yml`),
 * and `.npm`, the directory npm makes for the `npm root --global` Claude Code runs as it starts:
 * empty when npm writes no log (`npm_config_logs_max=0`, set by the adapters under the scrub).
 * Then the mount points a session that dies mid-command leaves there (#391), from the scrub's
 * `nLs()` denies relative to HOME that its start-up does not create (`.bash_login`, `.bash_logout`,
 * `.zprofile`, `.zshenv`, `.zlogin`, `.zlogout`, `.claude.json`, `.ssh`, `runners`,
 * `actions-runner`, and `.local/bin`, whose first missing component is made), `.mcp.json` (the
 * sandbox builder denies it in HOME and its ancestors), and `.claude/bridge-spawn`, the empty
 * directory Claude Code makes for its sandbox in `<homedir>/.claude` (crash or not), all seen
 * live on 2.1.319.
 */
export const HOME_PLACEHOLDERS: readonly string[] = [
  '.bash_aliases',
  '.bash_profile',
  '.bashrc',
  '.bunfig.toml',
  '.gitconfig',
  '.netrc',
  '.npmrc',
  '.profile',
  '.yarnrc',
  '.yarnrc.yml',
  '.zshrc',
  '.npm',
  // Mount points left by a session that died mid-command (#391).
  '.bash_login',
  '.bash_logout',
  '.zprofile',
  '.zshenv',
  '.zlogin',
  '.zlogout',
  '.claude.json',
  '.mcp.json',
  '.ssh',
  'runners',
  'actions-runner',
  '.local/bin',
  '.local',
  // Empty directories, children before their parents.
  '.claude/ssh',
  '.claude/bridge-spawn',
  '.claude',
  '.config/anthropic',
  '.config/gh',
  '.config/git',
  '.config/glab-cli',
  '.config/pip',
  '.config',
  '.pip',
];

/**
 * The environment the adapters add under the scrub (#263): npm writes no debug log for the
 * `npm root --global` Claude Code runs as it starts, nor for a Worker's own npm commands
 * ("If set to 0, no log files will be written for the current run", npm 10's `logs-max`).
 */
export const SANDBOX_ENV: Readonly<Record<string, string>> = { npm_config_logs_max: '0' };

/** A directory the sandbox may leave entries in, and which of `list`'s paths it had (#263). */
export interface ResidueDir {
  dir: string;
  before: Set<string>;
}

/** What a session's sandbox may leave behind, and what was there before it started (#263, #391). */
export interface SandboxResidue {
  cwd: string;
  /** Which of `CHECKOUT_RESIDUE` the checkout had. */
  before: Set<string>;
  /**
   * Linux only: `<cwd>/.git` was missing, so the empty `.git` bubblewrap mounts there for each
   * command (the scrub write-protects paths inside it whether or not it exists) is removed if a
   * session that died mid-command left it (#358, #391).
   */
  gitMissing?: boolean;
  /**
   * Linux only: the cwd's ancestors below HOME (below `/` for a cwd outside HOME) and the main
   * checkout of a linked worktree, with which of `ANCESTOR_PLACEHOLDERS` each had (#391).
   */
  ancestors?: ResidueDir[];
  /** Linux only, where the placeholders were observed; absent when the session has no HOME. */
  home?: ResidueDir;
}

/**
 * Snapshot the checkout, its ancestors, the main checkout of a linked worktree and `home` (the
 * HOME the session runs with) before a session under the sandbox starts. All but the checkout
 * only on Linux, where they were observed: elsewhere removing them would risk the races
 * `removeSandboxPlaceholders` narrows for no gain.
 */
export function residueSnapshot(
  cwd: string,
  home: string | undefined,
  platform: NodeJS.Platform = process.platform,
): SandboxResidue {
  const r: SandboxResidue = { cwd, before: placeholderSnapshot(cwd) };
  if (platform !== 'linux') return r;
  if (!exists(join(cwd, '.git'))) r.gitMissing = true;
  r.ancestors = residueDirs(cwd, home).map((dir) => ({
    dir,
    before: placeholderSnapshot(dir, ANCESTOR_PLACEHOLDERS),
  }));
  if (home !== undefined)
    r.home = { dir: home, before: placeholderSnapshot(home, HOME_PLACEHOLDERS) };
  return r;
}

/**
 * Remove what the session's sandbox left (#263, #391): the placeholders and mount points in the
 * checkout, its ancestors, the main checkout and `home` that were not there before and are still
 * empty (`removeSandboxPlaceholders`), and an empty `.git` in a cwd that had none (never one that
 * has a `HEAD`). A placeholder another session running at the same time made looks new to this
 * one and is removed too, and that session's sandbox may make it again; it is still only ever an
 * empty entry. Returns what was removed: relative to the cwd, `~/` for HOME, absolute for the rest.
 */
export function removeSandboxResidue(r: SandboxResidue): string[] {
  const removed = removeSandboxPlaceholders(r.cwd, r.before);
  if (r.gitMissing && !hasHead(join(r.cwd, '.git'))) {
    removed.push(...removeSandboxPlaceholders(r.cwd, new Set(), ['.git']));
  }
  for (const a of r.ancestors ?? []) {
    if (!isRealDir(a.dir)) continue;
    removed.push(
      ...removeSandboxPlaceholders(a.dir, a.before, ANCESTOR_PLACEHOLDERS).map((p) =>
        join(a.dir, p),
      ),
    );
  }
  if (r.home) {
    removed.push(
      ...removeSandboxPlaceholders(r.home.dir, r.home.before, HOME_PLACEHOLDERS).map((p) =>
        join('~', p),
      ),
    );
  }
  return removed;
}

/**
 * The directories besides the checkout and HOME where the sandbox leaves `.claude` and `.mcp.json`
 * mount points (#391): every ancestor of the cwd's real path, nearest first, up to but not
 * including HOME when the cwd is under HOME (HOME has its own list) and `/` otherwise (never a
 * write root), and the main checkout of a linked worktree (Claude Code's canonical git root).
 */
export function residueDirs(cwd: string, home: string | undefined): string[] {
  let at: string;
  try {
    at = realpathSync(cwd);
  } catch {
    return [];
  }
  let homeAt: string | undefined;
  try {
    homeAt = home === undefined ? undefined : realpathSync(home);
  } catch {
    homeAt = home === undefined ? undefined : resolve(home);
  }
  const dirs: string[] = [];
  for (let d = dirname(at); d !== dirname(d) && d !== homeAt; d = dirname(d)) dirs.push(d);
  const main = mainCheckout(at);
  if (main !== undefined && main !== at && main !== homeAt && !dirs.includes(main)) dirs.push(main);
  return dirs;
}

/**
 * The main checkout of the linked worktree at `cwd`: its `.git` file names the worktree's git
 * dir, whose `commondir` names the repo's `.git` directory, whose parent is the main checkout
 * (checked back: its `.git` is that directory). Undefined for anything else (a plain cwd, a main
 * checkout, a bare repo, a submodule, a link, anything unreadable).
 */
export function mainCheckout(cwd: string): string | undefined {
  try {
    const file = join(cwd, '.git');
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 4096) return undefined;
    const m = /^gitdir: (.+?)\r?\n?$/.exec(readFileSync(file, 'utf8'));
    if (!m?.[1]) return undefined;
    const gitdir = resolve(cwd, m[1]);
    let common = '.';
    try {
      common = readFileSync(join(gitdir, 'commondir'), 'utf8').trim() || '.';
    } catch {
      // A plain `.git` dir named directly: its own common dir.
    }
    const commonDir = realpathSync(resolve(gitdir, common));
    const main = dirname(commonDir);
    const mainGit = join(main, '.git');
    const g = lstatSync(mainGit);
    if (!g.isDirectory() || realpathSync(mainGit) !== commonDir) return undefined;
    return main;
  } catch {
    return undefined;
  }
}

/** A residue snapshot as JSON, for the record the crash sweep reads (#391). */
export interface ResidueRecord {
  cwd: string;
  before: string[];
  gitMissing?: boolean;
  ancestors?: { dir: string; before: string[] }[];
  home?: { dir: string; before: string[] };
}

export function residueRecord(r: SandboxResidue): ResidueRecord {
  return {
    cwd: r.cwd,
    before: [...r.before],
    ...(r.gitMissing ? { gitMissing: true } : {}),
    ...(r.ancestors
      ? { ancestors: r.ancestors.map((a) => ({ dir: a.dir, before: [...a.before] })) }
      : {}),
    ...(r.home ? { home: { dir: r.home.dir, before: [...r.home.before] } } : {}),
  };
}

/**
 * A residue snapshot read back from a record, or undefined if it is not one: every directory
 * absolute, every `before` entry a name its list has (so a record can only ever make the removal
 * keep more, never name other paths).
 */
export function residueFromRecord(o: unknown): SandboxResidue | undefined {
  const dir = (v: unknown, list: readonly string[]): ResidueDir | undefined => {
    if (typeof v !== 'object' || v === null) return undefined;
    const { dir: d, before: b } = v as { dir?: unknown; before?: unknown };
    if (typeof d !== 'string' || !isAbsolute(d) || !Array.isArray(b)) return undefined;
    if (!b.every((x): x is string => typeof x === 'string' && list.includes(x))) return undefined;
    return { dir: d, before: new Set(b) };
  };
  if (typeof o !== 'object' || o === null) return undefined;
  const rec = o as Partial<Record<keyof ResidueRecord, unknown>>;
  const cwd = dir({ dir: rec.cwd, before: rec.before }, CHECKOUT_RESIDUE);
  if (!cwd) return undefined;
  const r: SandboxResidue = { cwd: cwd.dir, before: cwd.before };
  if (rec.gitMissing === true) r.gitMissing = true;
  if (rec.ancestors !== undefined) {
    if (!Array.isArray(rec.ancestors)) return undefined;
    const ancestors = rec.ancestors.map((a) => dir(a, ANCESTOR_PLACEHOLDERS));
    if (!ancestors.every((a): a is ResidueDir => a !== undefined)) return undefined;
    r.ancestors = ancestors;
  }
  if (rec.home !== undefined) {
    const home = dir(rec.home, HOME_PLACEHOLDERS);
    if (!home) return undefined;
    r.home = home;
  }
  return r;
}

function exists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

/** Whether `gitDir` has a `HEAD` (a repo, or what may be one): never removed. */
function hasHead(gitDir: string): boolean {
  return exists(join(gitDir, 'HEAD'));
}

/** Whether `dir` is a real directory, not a symlink, and no symlink leads to it. */
function isRealDir(dir: string): boolean {
  try {
    return lstatSync(dir).isDirectory() && realpathSync(dir) === resolve(dir);
  } catch {
    return false;
  }
}

/**
 * Remove `full` only if it is still an empty regular file: renamed aside first (atomic), checked
 * there, then removed, or put back without overwriting what may have taken its name meanwhile.
 */
function removeEmptyFile(full: string): boolean {
  const aside = join(dirname(full), `.tacet-rm-${randomBytes(6).toString('hex')}`);
  renameSync(full, aside);
  try {
    const st = lstatSync(aside);
    if (st.isFile() && st.size === 0) {
      unlinkSync(aside);
      return true;
    }
  } catch {
    // Not removed: put back below, never left under the temporary name.
  }
  try {
    // Never over a file that took the name meanwhile: link fails rather than replace it.
    linkSync(aside, full);
    unlinkSync(aside);
  } catch {
    try {
      renameSync(aside, `${full}.tacet-kept-${randomBytes(4).toString('hex')}`);
    } catch {
      // Left under the temporary name: still the same file, never lost.
    }
  }
  return false;
}

/** Whether every parent of `rel` under `cwd` is a directory and not a symlink. */
function parentsAreDirs(cwd: string, rel: string): boolean {
  const segs = rel.split('/').slice(0, -1);
  for (let i = 1; i <= segs.length; i++) {
    try {
      const st = lstatSync(join(cwd, ...segs.slice(0, i)));
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Which of the sandbox's placeholder paths (`list`) exist in `cwd` now (before a session starts). */
export function placeholderSnapshot(
  cwd: string,
  list: readonly string[] = CHECKOUT_RESIDUE,
): Set<string> {
  return new Set(
    list.filter((p) => {
      try {
        lstatSync(join(cwd, p));
        return true;
      } catch {
        return false;
      }
    }),
  );
}

/**
 * Removes the placeholders a session's sandbox left in `cwd` (#263, #391): each path in `list`
 * (default `CHECKOUT_RESIDUE`) that was not there before (`before`) and is still a 0-byte
 * regular file or an empty directory. A file is first renamed aside and checked there, so one
 * that someone writes in its place meanwhile (git renaming a new `~/.gitconfig` over it, say) is
 * never removed: it is linked back, or, if the name was taken again meanwhile, kept beside it as
 * `<name>.tacet-kept-<random>`. A directory is removed only while empty (`rmdir` refuses
 * otherwise). Anything that existed before, has content, or is a link is kept, and
 * nothing behind a symlinked parent is touched, so a Worker's own file is never removed unless it
 * is empty and has one of these names (an empty `.env` it wrote is removed too). For a session
 * that never closed (a crash), the Mini-conductor calls it at its next start with the paths the
 * checkout's base commit or HEAD has as `before` (#263). Returns what was removed, relative to `cwd`;
 * errors leave the path in place.
 */
export function removeSandboxPlaceholders(
  cwd: string,
  before: ReadonlySet<string>,
  list: readonly string[] = CHECKOUT_RESIDUE,
): string[] {
  const removed: string[] = [];
  for (const p of list) {
    if (before.has(p)) continue;
    const full = join(cwd, p);
    // Only inside the checkout: every parent of a nested entry must be a real directory, never a
    // symlink a Worker (or the user) made, which would lead the removal elsewhere (#164 review).
    if (!parentsAreDirs(cwd, p)) continue;
    try {
      const st = lstatSync(full);
      if (st.isFile() && st.size === 0) {
        if (!removeEmptyFile(full)) continue;
      } else if (st.isDirectory() && readdirSync(full).length === 0) rmdirSync(full);
      else continue;
      removed.push(p);
    } catch {
      // Gone already, or not removable: left as it is.
    }
  }
  return removed;
}
