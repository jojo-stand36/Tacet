import { randomBytes } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  type Stats,
  statSync,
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
  /**
   * Linux only: the repo's common git dir (`gitCommonDir`, by its real path) when it had no
   * `config.lock` at the start, so the empty read-only one bubblewrap leaves there when a session
   * dies mid-command is removed (`removeSandboxConfigLock`, #395).
   */
  configLockDir?: string;
}

/**
 * Snapshot the checkout, its ancestors, the main checkout of a linked worktree, `home` (the
 * HOME the session runs with) and whether the repo's common git dir has a `config.lock` (#395)
 * before a session under the sandbox starts. All but the checkout only on Linux, where they were
 * observed: elsewhere removing them would risk the races `removeSandboxPlaceholders` narrows for
 * no gain. The checkout and HOME are recorded by their
 * real paths, so the removal can refuse either if a symlink takes its place later.
 */
export function residueSnapshot(
  cwd: string,
  home: string | undefined,
  platform: NodeJS.Platform = process.platform,
): SandboxResidue {
  const at = realOr(cwd);
  const r: SandboxResidue = { cwd: at, before: placeholderSnapshot(at) };
  if (platform !== 'linux') return r;
  if (!exists(join(at, '.git'))) r.gitMissing = true;
  r.ancestors = residueDirs(at, home).map((dir) => ({
    dir,
    before: placeholderSnapshot(dir, ANCESTOR_PLACEHOLDERS),
  }));
  if (home !== undefined) {
    const h = realOr(home);
    r.home = { dir: h, before: placeholderSnapshot(h, HOME_PLACEHOLDERS) };
  }
  const common = gitCommonDir(at);
  if (common !== undefined && !exists(join(common, 'config.lock'))) r.configLockDir = common;
  return r;
}

/** What `removeSandboxResidue` did, each path in the form of its return (#391). */
export interface ResidueCleanup {
  removed: string[];
  /**
   * Empty entries it would have removed but kept, because each is a mount point in a live
   * process's mount namespace: a sandboxed command still runs (#391). For a later sweep.
   */
  skipped: string[];
}

/**
 * Remove what the session's sandbox left (#263, #391): the placeholders and mount points in the
 * checkout, its ancestors, the main checkout and `home` that were not there before and are still
 * empty (`removeSandboxPlaceholders`), and an empty `.git` in a cwd that had none. The checkout,
 * HOME and each ancestor must still be real directories (never a symlink, nor reached through
 * one), or nothing in it is touched. A placeholder another session running at the same time made
 * looks new to this one and is removed too, and that session's sandbox may make it again; it is
 * still only ever an empty entry. An entry that is a mount point in any live process's mount
 * namespace (`mounted`: by default `/proc/<pid>/mountinfo`, Linux only) is kept and returned as
 * skipped: bubblewrap holds a write-denied path there for a sandboxed command still running (the
 * session's own, left by a Claude Code that died, or a concurrent session's), and removing it would
 * let that command write the path on the host (verified live, #391). Paths are relative to the
 * cwd, `~/` for HOME, absolute for the rest. `only`, in that same form, narrows the removal to
 * those entries and the listed directories that hold one (an earlier try's `skipped`: a listed
 * parent such as `~/.local` was kept only because the held entry was in it). Also the empty
 * read-only `config.lock` in the repo's common git dir, by the stricter rule of
 * `removeSandboxConfigLock` (#395).
 */
export function removeSandboxResidue(
  r: SandboxResidue,
  mounted: MountCheck = liveMountCheck(),
  only?: ReadonlySet<string>,
): ResidueCleanup {
  const removed: string[] = [];
  const skipped: string[] = [];
  const inDir = (
    dir: string,
    before: ReadonlySet<string>,
    list: readonly string[],
    as: (p: string) => string,
  ) => {
    const names =
      only === undefined
        ? list
        : list.filter((p) => {
            const at = as(p);
            return only.has(at) || [...only].some((o) => o.startsWith(`${at}/`));
          });
    if (names.length === 0 || !isRealDir(dir)) return;
    const kept: string[] = [];
    removed.push(...removeSandboxPlaceholders(dir, before, names, mounted, kept).map(as));
    skipped.push(...kept.map(as));
  };
  const own = (p: string) => p;
  inDir(r.cwd, r.before, CHECKOUT_RESIDUE, own);
  // An empty `.git` only: `rmdir` refuses one with anything in it (a repo's `HEAD`, say).
  if (r.gitMissing) inDir(r.cwd, new Set(), ['.git'], own);
  for (const a of r.ancestors ?? []) {
    inDir(a.dir, a.before, ANCESTOR_PLACEHOLDERS, (p) => join(a.dir, p));
  }
  if (r.home) inDir(r.home.dir, r.home.before, HOME_PLACEHOLDERS, (p) => join('~', p));
  if (r.configLockDir !== undefined) {
    const lock = join(r.configLockDir, 'config.lock');
    if (only === undefined || only.has(lock)) {
      const done = removeSandboxConfigLock(r.configLockDir, mounted);
      if (done === 'removed') removed.push(lock);
      else if (done === 'held') skipped.push(lock);
    }
  }
  return { removed, skipped };
}

/**
 * Remove the `config.lock` a session that died mid-command left in the repo's common git dir
 * `gitDir` (#395): Claude Code's sandbox write-denies it (`So()`'s list, and the scrub's `nLs()`
 * for the original cwd's `.git`), so while a command runs bubblewrap mounts `/dev/null` on an empty
 * 0444 file there, and a Claude Code that dies mid-command leaves it, after which every `git config`
 * write to the repo fails ("could not lock config file"). The caller vouches that `gitDir` had no
 * `config.lock` at the start of the session. Removed only while `gitDir` is a real directory (never
 * a symlink, nor reached through one) and the lock is a regular file (not a link) of 0 bytes with
 * no write bit in its mode: git creates its own lock writable (`O_CREAT | O_EXCL`, mode 0666 less
 * the umask) and writes the new config into it, so a lock git holds is never removed. One that is
 * a mount point in a live process's mount namespace (`mounted`) is `held`: a sandboxed command
 * still runs, as for `removeSandboxPlaceholders`. Renamed aside and checked again there before it
 * is unlinked (`removeEmptyFile`). Returns what it did; errors keep the lock.
 */
export function removeSandboxConfigLock(
  gitDir: string,
  mounted: MountCheck = liveMountCheck(),
): 'removed' | 'held' | 'kept' {
  if (!isRealDir(gitDir)) return 'kept';
  const lock = join(gitDir, 'config.lock');
  const sandboxLock = (st: Stats) => st.isFile() && st.size === 0 && (st.mode & 0o222) === 0;
  try {
    if (!sandboxLock(lstatSync(lock))) return 'kept';
    let held: boolean;
    try {
      held = mounted(lock);
    } catch {
      held = true;
    }
    if (held) return 'held';
    return removeEmptyFile(lock, sandboxLock) ? 'removed' : 'kept';
  } catch {
    return 'kept';
  }
}

/**
 * Whether `path` is a mount point now (#391): in the adapters, in the mount namespace of some live
 * process, where bubblewrap mounts each write-denied path while a sandboxed command runs.
 * `under(dir)` says whether any mount point lies inside `dir` (a check without it holds none), and
 * `unknown()` whether the mount tables could not be read, so that everything counts as held (a
 * check without it never says so). Both by real path, as the mount tables name them.
 */
export interface MountCheck {
  (path: string): boolean;
  under?: (dir: string) => boolean;
  unknown?: () => boolean;
}

/**
 * The mount points of a `/proc/<pid>/mountinfo` text: each line's fifth field, with the kernel's
 * octal escapes (`\040` for a space, `\011`, `\012`, `\134`) undone. The paths are as the
 * process sees them from its root; for bubblewrap's binds of the sandbox (`--ro-bind / /` and the
 * deny paths over it) that is the same path as on the host.
 */
export function mountPoints(mountinfo: string): string[] {
  const out: string[] = [];
  for (const line of mountinfo.split('\n')) {
    const at = line.split(' ')[4];
    if (at === undefined || at === '') continue;
    out.push(
      at.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8))),
    );
  }
  return out;
}

/**
 * How `liveMountinfo` reads `/proc` (#391): `node:fs` by default, a stand-in in tests. Each call
 * throws as `node:fs` does, with the error's `code` (`ENOENT` for a process that is gone).
 * `owner` is the uid that owns a path (`stat`).
 */
export interface ProcReader {
  list(path: string): string[];
  read(path: string): string;
  link(path: string): string;
  owner(path: string): number;
}

const NODE_PROC: ProcReader = {
  list: (p) => readdirSync(p),
  read: (p) => readFileSync(p, 'utf8'),
  link: (p) => readlinkSync(p),
  owner: (p) => statSync(p).uid,
};

/** Whether `err` says the process or thread is gone. */
function gone(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ESRCH';
}

/**
 * The `mountinfo` of every mount namespace a live process is in (#391), once per namespace (by
 * `ns/mnt`, read again after the `mountinfo` and counted only if unchanged, so a pid reused in
 * between never stands for a namespace it did not read). A process whose own entry can't be read,
 * for any reason (`EINVAL` once its main thread has exited while other threads run; even `ENOENT`,
 * which the kernel also returns for a while as a leader thread exits with others still running),
 * is read through its threads (`/proc/<pid>/task/<tid>`) until one reads; one whose threads can't
 * be listed because it has vanished (`ENOENT`, `ESRCH`), or whose every thread is a zombie (it
 * holds no mount namespace), is left out. A process that still exists but can't be read through
 * any thread is left out too when another user owns it (`stat` of `/proc/<pid>`; with `hidepid`
 * no other user's process can be read, and one that can't be listed is never seen). Undefined,
 * meaning unknown (every path counts as held), when a process of this user's (`uid`; or of anyone,
 * when the uid or the owner can't be told) can't be read through any thread, when no table was
 * read at all, or when this process's own mount namespace can't be read or was not among those
 * read. Throws only if `proc` can't be listed.
 */
export function liveMountinfo(
  proc = '/proc',
  fs: ProcReader = NODE_PROC,
  /** This process's uid; null where there is none to tell (every unreadable process then counts). */
  uid: number | null = process.getuid?.() ?? null,
): string[] | undefined {
  const nsOf = (dir: string): string | undefined => {
    try {
      return fs.link(join(dir, 'ns', 'mnt'));
    } catch {
      return undefined;
    }
  };
  const own = nsOf(join(proc, 'self'));
  if (own === undefined) return undefined;
  const texts: string[] = [];
  const seen = new Set<string>();
  /** One process's or thread's table: read (or its namespace already was), gone, or not read. */
  const readAt = (dir: string): 'read' | 'gone' | 'failed' => {
    const ns = nsOf(dir);
    if (ns !== undefined && seen.has(ns)) return 'read';
    let text: string;
    try {
      text = fs.read(join(dir, 'mountinfo'));
    } catch (err) {
      return gone(err) ? 'gone' : 'failed';
    }
    if (ns !== undefined && nsOf(dir) === ns) seen.add(ns);
    texts.push(text);
    return 'read';
  };
  /** Whether a thread whose table can't be read holds no namespace: gone, a zombie or dead. */
  const dead = (dir: string): boolean => {
    try {
      const stat = fs.read(join(dir, 'stat'));
      const state = stat.slice(stat.lastIndexOf(')') + 1).trim()[0];
      return state === 'Z' || state === 'X';
    } catch (err) {
      return gone(err);
    }
  };
  /** Whether a process that can't be read may be ignored: another user's, or gone meanwhile. */
  const notMine = (dir: string): boolean => {
    if (uid === null) return false;
    try {
      return fs.owner(dir) !== uid;
    } catch (err) {
      return gone(err);
    }
  };
  for (const n of fs.list(proc)) {
    if (!/^\d+$/.test(n)) continue;
    const at = join(proc, n);
    // Gone or not, its threads tell: `ENOENT` may only mean its leader thread is exiting.
    if (readAt(at) === 'read') continue;
    let tids: string[];
    try {
      tids = fs.list(join(at, 'task'));
    } catch (err) {
      if (gone(err) || notMine(at)) continue;
      return undefined;
    }
    let read = false;
    let live = false;
    for (const t of tids) {
      const r = readAt(join(at, 'task', t));
      if (r === 'read') {
        read = true;
        break;
      }
      if (r === 'failed' && !dead(join(at, 'task', t))) live = true;
    }
    if (!read && live && !notMine(at)) return undefined;
  }
  if (texts.length === 0 || !seen.has(own)) return undefined;
  return texts;
}

/**
 * A `MountCheck` over the live processes' mount namespaces (#391), read once, on its first
 * question, so a cleanup that finds nothing to remove reads nothing. Off Linux nothing is a mount
 * point for it (the sandbox residue is removed only on Linux, the checkout's placeholders aside).
 * If the mount tables can't be read (`read` throws, returns undefined, or reads no table at all),
 * everything counts as one, and as lying under any directory: nothing is removed, and `unknown()`
 * says so (false until a question was asked).
 */
export function liveMountCheck(
  read: () => Iterable<string> | undefined = liveMountinfo,
  platform: NodeJS.Platform = process.platform,
): MountCheck {
  if (platform !== 'linux') {
    return Object.assign((_: string) => false, { under: () => false, unknown: () => false });
  }
  let points: Set<string> | undefined;
  let unknown = false;
  const load = (): Set<string> => {
    if (points === undefined) {
      points = new Set();
      try {
        const texts = read();
        let tables = 0;
        for (const text of texts ?? []) {
          tables++;
          for (const p of mountPoints(text)) points.add(p);
        }
        unknown = tables === 0;
      } catch {
        unknown = true;
      }
    }
    return points;
  };
  return Object.assign((path: string) => load().has(path) || unknown, {
    under: (dir: string) => {
      const inside = `${dir.replace(/\/+$/, '')}/`;
      return [...load()].some((p) => p.startsWith(inside)) || unknown;
    },
    unknown: () => unknown,
  });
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
 * The git dirs of the checkout at `cwd` that lie outside it, by their real paths: where its `.git`
 * is a file (a linked worktree, a submodule, `--separate-git-dir`), the dir it names and that
 * dir's common dir (`commondir`: the repo's shared `.git`, wherever it is: a main checkout's, a
 * bare repo, a separate git dir); where `.git` is a link, where it points. Empty for a plain `.git`
 * dir (inside the checkout) or anything unreadable. Also the narrowing's (#393).
 */
export function gitDirs(cwd: string): string[] {
  const file = join(cwd, '.git');
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink()) return statSync(file).isDirectory() ? [realpathSync(file)] : [];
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
 * The repo's common git dir for the checkout at `cwd`, by its real path (#395): its `.git` when
 * that is a directory (a main checkout), or else the last of `gitDirs` (the `commondir` of the dir
 * a `.git` file names, wherever it is: a main checkout's `.git`, a bare repo, a separate git dir;
 * where `.git` is a link, where it points). Undefined when there is none or it can't be read.
 */
export function gitCommonDir(cwd: string): string | undefined {
  try {
    const dot = join(cwd, '.git');
    if (lstatSync(dot).isDirectory()) return realpathSync(dot);
  } catch {
    return undefined;
  }
  return gitDirs(cwd).at(-1);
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
  configLockDir?: string;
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
    ...(r.configLockDir !== undefined ? { configLockDir: r.configLockDir } : {}),
  };
}

/**
 * A residue snapshot read back from a record, or undefined if it is not one. The record lives in
 * the temp root, where a sandboxed command or any process of the user's can write (#390), so it
 * is checked: every directory absolute and every `before` entry a name its list has; its HOME the
 * sweeping adapter's own (`home`, compared after symlinks; none on both sides, or the same); the
 * checkout and HOME real directories (never a symlink, nor reached through one); and its ancestors
 * recomputed from the checkout and HOME as at the start (`residueDirs`), each taking the recorded
 * `before` only when the record has that dir (a dir it names that is not one of them is ignored,
 * one it lacks is skipped). Still trusted: the checkout path (any real directory) and every
 * `before` snapshot. So a forged record naming a dead host can make the sweep remove entries that
 * were there before but are empty, of the listed names only (never one with content, a link, or
 * one behind a symlinked parent), in HOME, in any real directory it names as the checkout (and an
 * empty `.git` there), in that directory's ancestors (below HOME, or below `/` outside it) and in
 * its main checkout. Moving the record out of the sandbox's write roots is tracked with #393.
 * Its `configLockDir` (#395) is taken only when it is the checkout's common git dir worked out
 * again (`gitCommonDir`), so a forged record can also make the sweep remove an empty, read-only
 * `config.lock` (never a writable or non-empty one: git's own) from the common git dir of the
 * real directory it names as the checkout.
 */
export function residueFromRecord(
  o: unknown,
  home: string | undefined,
): SandboxResidue | undefined {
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
  if (!cwd || !isRealDir(cwd.dir)) return undefined;
  const r: SandboxResidue = { cwd: cwd.dir, before: cwd.before };
  if (rec.gitMissing === true) r.gitMissing = true;
  if (rec.home !== undefined) {
    const h = dir(rec.home, HOME_PLACEHOLDERS);
    if (!h || home === undefined || h.dir !== realOr(home) || !isRealDir(h.dir)) return undefined;
    r.home = h;
  } else if (home !== undefined) return undefined;
  if (rec.ancestors !== undefined) {
    if (!Array.isArray(rec.ancestors)) return undefined;
    const recorded = rec.ancestors.map((a) => dir(a, ANCESTOR_PLACEHOLDERS));
    if (!recorded.every((a): a is ResidueDir => a !== undefined)) return undefined;
    const before = new Map(recorded.map((a) => [a.dir, a.before]));
    r.ancestors = residueDirs(r.cwd, r.home?.dir).flatMap((d) => {
      const b = before.get(d);
      return b !== undefined && isRealDir(d) ? [{ dir: d, before: b }] : [];
    });
  }
  if (rec.configLockDir !== undefined) {
    if (typeof rec.configLockDir !== 'string' || !isAbsolute(rec.configLockDir)) return undefined;
    if (rec.configLockDir === gitCommonDir(r.cwd)) r.configLockDir = rec.configLockDir;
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

/** `p` after symlinks, or as it is (absolute) when that can't be told. */
function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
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
 * Remove `full` only if it is still an empty regular file (and passes `ok`): renamed aside first
 * (atomic), checked there, then removed, or put back without overwriting what may have taken its
 * name meanwhile.
 */
function removeEmptyFile(full: string, ok: (st: Stats) => boolean = () => true): boolean {
  const aside = join(dirname(full), `.tacet-rm-${randomBytes(6).toString('hex')}`);
  renameSync(full, aside);
  try {
    const st = lstatSync(aside);
    if (st.isFile() && st.size === 0 && ok(st)) {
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
 * otherwise). An entry that is a mount point in a live process's mount namespace (`mounted`, see
 * `removeSandboxResidue`, asked by the real path of `cwd`, as the mount tables name it; a `cwd`
 * that does not resolve removes nothing; a check that throws counts as held) is kept and its path
 * pushed onto `skipped`, if given (#391). Anything that existed before, has content, or is a link
 * is kept, and nothing behind a symlinked parent is touched, so a Worker's own file is never removed unless it
 * is empty and has one of these names (an empty `.env` it wrote is removed too). For a session
 * that never closed (a crash), the Mini-conductor calls it at its next start with the paths the
 * checkout's base commit or HEAD has as `before` (#263). Returns what was removed, relative to `cwd`;
 * errors leave the path in place.
 */
export function removeSandboxPlaceholders(
  cwd: string,
  before: ReadonlySet<string>,
  list: readonly string[] = CHECKOUT_RESIDUE,
  mounted: MountCheck = liveMountCheck(),
  skipped?: string[],
): string[] {
  const removed: string[] = [];
  // By its real path, as the mount tables name what bubblewrap holds: unknown, nothing goes.
  let at: string;
  try {
    at = realpathSync(cwd);
  } catch {
    return removed;
  }
  for (const p of list) {
    if (before.has(p)) continue;
    const full = join(at, p);
    // Only inside the checkout: every parent of a nested entry must be a real directory, never a
    // symlink a Worker (or the user) made, which would lead the removal elsewhere (#164 review).
    if (!parentsAreDirs(at, p)) continue;
    try {
      const st = lstatSync(full);
      const file = st.isFile() && st.size === 0;
      if (!file && !(st.isDirectory() && readdirSync(full).length === 0)) continue;
      // Held by bubblewrap for a command still running: removing it would lift its protection.
      // A check that fails counts as held.
      let held: boolean;
      try {
        held = mounted(full);
      } catch {
        held = true;
      }
      if (held) {
        skipped?.push(p);
        continue;
      }
      if (file) {
        if (!removeEmptyFile(full)) continue;
      } else rmdirSync(full);
      removed.push(p);
    } catch {
      // Gone already, or not removable: left as it is.
    }
  }
  return removed;
}
