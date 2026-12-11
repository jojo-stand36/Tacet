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
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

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
 * `removeSandboxConfigLock` (#395; `open` is its open-file check).
 */
export function removeSandboxResidue(
  r: SandboxResidue,
  mounted: MountCheck = liveMountCheck(),
  only?: ReadonlySet<string>,
  open: OpenCheck = liveOpenCheck(),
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
      const done = removeSandboxConfigLock(r.configLockDir, mounted, open);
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
 * 0444 file there, and a Claude Code that dies mid-command leaves it, after which each
 * `git config` write to the repo fails ("could not lock config file"). The caller vouches that
 * `gitDir` had no `config.lock` at the start of the session. Removed only while `gitDir` is a real
 * directory (never a symlink, nor reached through one) and the lock is a regular file (not a link)
 * of this user's, of 0 bytes, with no write bit in its mode, that no live process has open (`open`,
 * by default every `/proc/<pid>/fd`; a check that throws keeps it) and that is not a mount point in
 * a live process's mount namespace (`mounted`; if it is, it is `held`: a sandboxed command still
 * runs, as for `removeSandboxPlaceholders`), and not while the repo's `config` has no write bit (by
 * `lstat`, or when that can't be told), where such a lock is left for the user to remove. Mode and
 * size alone would not do: git creates its lock with `O_CREAT | O_EXCL` and mode 0666 less the
 * umask, and `git config` then gives it the mode of the config it replaces before it writes the new
 * config into it (git 2.43: `chmod`, `write`, `rename`), so a live git's lock is also 0444 and
 * empty for a while whenever `config` has no write bit, under any umask, and otherwise under `umask
 * 0222` or on a file system that forces modes; but git holds it open from creating it until it
 * closes it just before the rename (seen with git 2.43). What is left: a lock its holder has closed
 * but not yet renamed or removed, one a tool creates and opens only later (not git's way), one held
 * by another user's process (root's, for a user who is not root), whose open files this user can't
 * read, one held by a process of this user's that the kernel hides from this process likewise (not
 * dumpable, other real, saved or group ids, or permitted capabilities beyond this process's
 * effective ones: `hiddenByKernel`; it still creates files as this user; see `liveOpenCheck` for
 * the cases), and one a process has open only under another name (a hard link, or a bind mount of
 * the file elsewhere; the check `stat`s only fds whose link names a `config.lock`). Each such lock
 * is also 0444 and empty only under a `umask` with every write bit set or on a file system that
 * forces modes (a holder that copies the mode of a `config` with no write bit is kept above). The
 * other way, an fd of the user's whose link or file can't be read (`ESTALE`, `EIO`) keeps the lock
 * for as long as it stays open.
 * Renamed aside and checked again there (the same file, still a lock by this rule) before it is
 * unlinked (`removeEmptyFile`). A crash between the two leaves an empty `.tacet-rm-<hex>` in
 * `gitDir`, and a lock that changed meanwhile while its name was taken again is kept as
 * `config.lock.tacet-kept-<hex>`: git ignores both. Returns what it did; errors keep the lock.
 */
export function removeSandboxConfigLock(
  gitDir: string,
  mounted: MountCheck = liveMountCheck(),
  open: OpenCheck = liveOpenCheck(),
  /** This process's uid; null where there is none to tell (nothing is removed then). */
  uid: number | null = process.getuid?.() ?? null,
): 'removed' | 'held' | 'kept' {
  if (!isRealDir(gitDir) || uid === null) return 'kept';
  const lock = join(gitDir, 'config.lock');
  const sandboxLock = (st: Stats) =>
    st.isFile() && st.size === 0 && (st.mode & 0o222) === 0 && st.uid === uid;
  try {
    const first = lstatSync(lock);
    if (!sandboxLock(first) || readOnlyConfig(gitDir)) return 'kept';
    let held: boolean;
    try {
      held = mounted(lock);
    } catch {
      held = true;
    }
    if (held) return 'held';
    let inUse: boolean;
    try {
      inUse = open({ dev: first.dev, ino: first.ino, path: lock });
    } catch {
      inUse = true;
    }
    if (inUse) return 'kept';
    const same = (st: Stats) => sandboxLock(st) && st.dev === first.dev && st.ino === first.ino;
    return removeEmptyFile(lock, same) ? 'removed' : 'kept';
  } catch {
    return 'kept';
  }
}

/**
 * Whether `<gitDir>/config` is there with no write bit in its mode (#395), or that can't be told:
 * git gives its lock the mode of the config it replaces (`chmod`, before it writes the new config
 * into it), so a live git's lock in such a repo is then 0444 and empty under the normal umask.
 * By `lstat`: for a config that is a link, git takes its lock beside the link's target instead.
 */
function readOnlyConfig(gitDir: string): boolean {
  try {
    return (lstatSync(join(gitDir, 'config')).mode & 0o222) === 0;
  } catch (err) {
    return !gone(err);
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

/** Whether a thread whose table can't be read holds nothing any more: gone, a zombie or dead. */
function deadThread(fs: Pick<ProcReader, 'read'>, dir: string): boolean {
  try {
    const stat = fs.read(join(dir, 'stat'));
    const state = stat.slice(stat.lastIndexOf(')') + 1).trim()[0];
    return state === 'Z' || state === 'X';
  } catch (err) {
    return gone(err);
  }
}

/**
 * Whether a thread whose `mountinfo` can't be read holds no mount namespace any more (#403): its
 * `ns/mnt` link, read after that failure, says `ENOENT`. The kernel answers so only for a thread
 * that holds none: one already reaped (at lookup), or one whose `nsproxy` is gone (`ns_get_name`
 * finds no namespace; a thread this process may not inspect answers `EACCES`, and so does a reaped
 * thread while its dentry is held, `proc_ns_readlink`, holding nothing either way), which `do_exit`
 * drops in `exit_task_namespaces` before `exit_notify` makes the thread a zombie, and the same
 * missing `nsproxy` is what makes `mountinfo` answer `EINVAL` (`mounts_open_common`). So an exiting
 * process of this user's, still running (`R`) in that window, never stands for a live one that
 * can't be read, while one that can't be read for any other reason (`EACCES` from an LSM, say, with
 * its namespace still held) still counts. Checked against Linux 6.18's `fs/proc_namespace.c`,
 * `fs/proc/namespaces.c`, `fs/nsfs.c`, `fs/namespace.c` and `kernel/exit.c`, and seen live on 6.18
 * (threads of exiting processes reading `EINVAL` with `ns/mnt` `ENOENT` in state `R`).
 */
function noMountNs(fs: Pick<ProcReader, 'link'>, dir: string): boolean {
  try {
    fs.link(join(dir, 'ns', 'mnt'));
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
  }
}

/**
 * Whether a process that can't be read may be ignored: another user's (`stat` of `/proc/<pid>`,
 * which the kernel gives to the process's effective uid, dumpable or not: only the entries inside
 * it go to root for a process that is not dumpable), or gone meanwhile. Never where this
 * process's uid can't be told (`uid` null).
 */
function othersProcess(fs: Pick<ProcReader, 'owner'>, dir: string, uid: number | null): boolean {
  if (uid === null) return false;
  try {
    return fs.owner(dir) !== uid;
  } catch (err) {
    return gone(err);
  }
}

/**
 * The `mountinfo` of every mount namespace a live process is in (#391), once per namespace (by
 * `ns/mnt`, read again after the `mountinfo` and counted only if unchanged, so a pid reused in
 * between never stands for a namespace it did not read). A process whose own entry can't be read,
 * for any reason (`EINVAL` once its main thread has exited while other threads run; even `ENOENT`,
 * which the kernel also returns for a while as a leader thread exits with others still running), is
 * read through its threads (`/proc/<pid>/task/<tid>`) until one reads; one whose threads can't be
 * listed because it has vanished (`ENOENT`, `ESRCH`), or whose every thread is a zombie or has
 * already dropped its mount namespace as it exits (`noMountNs`, #403), is left out, once its own
 * entry, read again after its threads, reads nothing either (a non-leader thread that execs takes
 * the leader's tid, so the entry then names it). A process that still exists but can't be read
 * through any thread is left out too when another user owns it (`stat` of `/proc/<pid>`; with
 * `hidepid` no other user's process can be read, and one that can't be listed is never seen).
 * Undefined, meaning unknown (every path counts as held), when a process of this user's (`uid`; or
 * of anyone, when the uid or the owner can't be told) can't be read through any thread, when no
 * table was read at all, or when this process's own mount namespace can't be read or was not among
 * those read. Throws only if `proc` can't be listed.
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
  /**
   * One process's or thread's table: read (or its namespace already was), none (gone, or it
   * holds no mount namespace any more: `noMountNs`), or not read.
   */
  const readAt = (dir: string): 'read' | 'none' | 'failed' => {
    const ns = nsOf(dir);
    if (ns !== undefined && seen.has(ns)) return 'read';
    let text: string;
    try {
      text = fs.read(join(dir, 'mountinfo'));
    } catch (err) {
      return gone(err) || noMountNs(fs, dir) ? 'none' : 'failed';
    }
    if (ns !== undefined && nsOf(dir) === ns) seen.add(ns);
    texts.push(text);
    return 'read';
  };
  const dead = (dir: string) => deadThread(fs, dir);
  const notMine = (dir: string) => othersProcess(fs, dir, uid);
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
    if (read) continue;
    // A non-leader thread that execs takes the leader's tid once the leader has exited
    // (`de_thread`): a scan that saw the leader exiting and then the exec'ing thread's old tid
    // gone missed the live process, which its own entry now names (#403).
    const again = readAt(at);
    if (again === 'read') continue;
    if (again === 'failed' && !dead(at)) live = true;
    if (live && !notMine(at)) return undefined;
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

/** A file as `lstat` names it: its device and inode (#395). */
export interface FileId {
  dev: number;
  ino: number;
}

/** What the open-file check looks for (#395): the file's device and inode, and its path. */
export interface OpenFile extends FileId {
  path: string;
}

/**
 * Whether a file (`OpenFile`) is open in a live process now (#395), or that can't be told: either
 * way it must be kept. A check that throws counts as open.
 */
export type OpenCheck = (file: OpenFile) => boolean;

/**
 * How `liveOpenCheck` reads `/proc`: `ProcReader`'s calls (`link` for the text of an fd's link),
 * and `id`, the device and inode of the file an fd names (`stat` through the link).
 */
export interface FdReader extends Pick<ProcReader, 'list' | 'read' | 'link' | 'owner'> {
  id(path: string): FileId;
}

const NODE_FD: FdReader = {
  list: (p) => readdirSync(p),
  read: (p) => readFileSync(p, 'utf8'),
  link: (p) => readlinkSync(p),
  owner: (p) => statSync(p).uid,
  id: (p) => {
    const st = statSync(p);
    return { dev: st.dev, ino: st.ino };
  },
};

/**
 * A process's credentials as its `/proc/<pid>/status` gives them (#395): the real, effective,
 * saved and file-system uids and gids, and the permitted and effective capability sets. The kernel
 * lets any process read any other's `status` (short of `hidepid`), its open files or not.
 */
export interface ProcCreds {
  uid: readonly [string, string, string, string];
  gid: readonly [string, string, string, string];
  capPrm: bigint;
  capEff: bigint;
}

/** A process's `ProcCreds`, from `<dir>/status`; undefined if it can't be read or parsed. */
export function procCreds(fs: Pick<ProcReader, 'read'>, dir: string): ProcCreds | undefined {
  let text: string;
  try {
    text = fs.read(join(dir, 'status'));
  } catch {
    return undefined;
  }
  const field = (key: string) => new RegExp(`^${key}:[ \t]*(.*)$`, 'm').exec(text)?.[1]?.trim();
  const ids = (key: string) => {
    const v = field(key)?.split(/\s+/);
    return v?.length === 4 && v.every((n) => /^\d+$/.test(n))
      ? (v as unknown as readonly [string, string, string, string])
      : undefined;
  };
  const caps = (key: string) => {
    const v = field(key);
    return v !== undefined && /^[0-9a-f]+$/.test(v) ? BigInt(`0x${v}`) : undefined;
  };
  const uid = ids('Uid');
  const gid = ids('Gid');
  const capPrm = caps('CapPrm');
  const capEff = caps('CapEff');
  if (!uid || !gid || capPrm === undefined || capEff === undefined) return undefined;
  return { uid, gid, capPrm, capEff };
}

/** `CAP_SYS_PTRACE` (`linux/capability.h`: 19) as a bit of a `status` capability set. */
const CAP_SYS_PTRACE = 1n << 19n;

/**
 * Whether the kernel hides a process's open files from this process (`mine`) for a reason the
 * other's `status` (`theirs`) shows, the way it hides another user's (#395). The kernel follows a
 * process's `fd` links only for a caller that may ptrace-read it (`ptrace_may_access` with
 * `PTRACE_MODE_READ_FSCREDS`): one whose file-system uid and gid equal the process's real,
 * effective and saved uids and gids, and whose effective capabilities hold the process's permitted
 * set (same user namespace); a caller with `CAP_SYS_PTRACE` in its effective set may read any. So
 * when this process lacks `CAP_SYS_PTRACE`, a process of this user's whose real or saved uid, or
 * whose real, effective or saved gid, is not this process's (a shell started with `sg` or `newgrp`,
 * such as `newgrp docker`; a rootful `docker run -u <uid>`, whose gid is 0; or a service with a
 * group of its own), or whose permitted capabilities go beyond this process's effective ones (file
 * or ambient capabilities; for root, a container's init with one capability more than the session,
 * the case seen), is hidden by design, and nothing it holds can be told. False when either `status`
 * can't be read, or when this process has `CAP_SYS_PTRACE`: a process this process still can't read
 * is then not explained (an LSM, say) and is kept. This models the rule for a process in this
 * process's own user namespace only: the kernel hides more from one in another (it then asks for
 * `CAP_SYS_PTRACE` there instead of comparing capability sets), which this does not explain, so
 * such a process errs toward counting (the lock is kept).
 */
export function hiddenByCreds(mine: ProcCreds | undefined, theirs: ProcCreds | undefined): boolean {
  if (mine === undefined || theirs === undefined) return false;
  if ((mine.capEff & CAP_SYS_PTRACE) !== 0n) return false;
  const fsuid = mine.uid[3];
  const fsgid = mine.gid[3];
  if (theirs.uid.slice(0, 3).some((u) => u !== fsuid)) return true;
  if (theirs.gid.slice(0, 3).some((g) => g !== fsgid)) return true;
  return (theirs.capPrm & ~mine.capEff) !== 0n;
}

/**
 * Whether the kernel hides the open files of a process of this user's (`dir`, `/proc/<pid>`) from
 * this process by design (#395): it is not dumpable, or `hiddenByCreds` says so (`mine`, this
 * process's `ProcCreds`). A process that is not dumpable (`PR_SET_DUMPABLE` 0, or credentials
 * changed without an exec, as `(sd-pam)` drops root's) is read only by a caller with
 * `CAP_SYS_PTRACE`, and the kernel then gives the entries in its `/proc/<pid>` (`fd` among them)
 * to root, or to its user namespace's root, while `/proc/<pid>` itself stays its effective uid's:
 * so its `fd` owned by another uid than this user's tells it. Seen on GitHub's Ubuntu runner, as
 * its non-root `runner`: `(sd-pam)` of the user's `systemd --user` (not dumpable) and that
 * `systemd` (`CapPrm` holding `CAP_WAKE_ALARM`), each of which kept every lock until then. An exec
 * makes a process dumpable again (where its real and effective ids agree), so a git command is
 * hidden this way only when `hiddenByCreds` says so, or when its exec left it not dumpable: a git
 * binary this user can't read (execute-only: the kernel's `BINPRM_FLAGS_ENFORCE_NONDUMP`), or an
 * exec that changes credentials (set-user-id or set-group-id, file capabilities); and so is a
 * program that takes the lock in its own process after making itself not dumpable. For root the
 * `fd` owner tells nothing (it stays root's either way). False where `uid` is null, where the
 * owner can't be read and the credentials don't tell, and where this process has `CAP_SYS_PTRACE`
 * in its effective set (`mine`): it may read a process that is not dumpable, so one it still
 * can't read is not explained and counts.
 */
export function hiddenByKernel(
  fs: Pick<ProcReader, 'read' | 'owner'>,
  dir: string,
  uid: number | null,
  mine: ProcCreds | undefined,
): boolean {
  if (uid === null) return false;
  if (mine !== undefined && (mine.capEff & CAP_SYS_PTRACE) !== 0n) return false;
  try {
    if (fs.owner(join(dir, 'fd')) !== uid) return true;
  } catch {
    // Unknown: the credentials may still tell.
  }
  return hiddenByCreds(mine, procCreds(fs, dir));
}

/**
 * An `OpenCheck` over the live processes' open files (#395): each question walks every
 * `/proc/<pid>/fd/*`, reads each link's text (`readlink`, which the kernel answers from its own
 * record of the path and never asks the file's file system), and only for an fd whose text is the
 * file's path or ends in `/<its name>` compares the device and inode (`stat` through the link)
 * with the file's. So a hung FUSE or NFS file some process has open never hangs the check, unless
 * it has the same name; a process in another mount namespace (a sandbox's) shows the path as its
 * namespace names it, hence the name alone; and a file a process has open only under another name
 * (a hard link, or a bind mount of the file under another name) is not seen. An fd whose link or
 * file can't be read (`ESTALE`, `EIO`, `EACCES`) leaves that table unread, and a process of this
 * user's then counts as holding the file for as long as it keeps that fd open, which may be the
 * rest of its life: the lock is kept until then.
 *
 * A process whose own `fd` can't be listed (its main thread has exited while other threads run,
 * say), or lists empty (as it does for root once the main thread has exited, so an empty list is
 * no answer), is read through its threads' (`/proc/<pid>/task/<tid>/fd`), up to the first that
 * lists a table that is not empty: threads with fd tables of their own (`clone` without
 * `CLONE_FILES`) are rare, and only that first table is read. One that has vanished, or whose
 * threads are all zombies, is left out, and so, as for `liveMountinfo`, is one that can't be read
 * and that another user owns (`hidepid`, say). So is one of this user's that the kernel hides
 * from this process by design while this process lacks `CAP_SYS_PTRACE` (`hiddenByKernel`): not
 * dumpable (its `fd` given to root), or with a real or saved uid, or a real, effective or saved
 * gid, not this process's, or permitted capabilities beyond this process's effective ones
 * (`hiddenByCreds`). Without this, nothing was ever removed on GitHub's Ubuntu runner, as its
 * non-root `runner` (#395, CI: the user's `(sd-pam)` and `systemd --user`). Such a process still
 * creates files as this user, so one could hold the lock, and that is left to chance, as for
 * another user's: a git run with another gid (from an `sg` or `newgrp` shell, such as
 * `newgrp docker`, or in a rootful `docker run -u <uid>`, whose gid is 0), a git binary this user
 * can't read (execute-only, so its process stays not dumpable), a git whose exec changes its
 * credentials (set-user-id or set-group-id, file capabilities), or a program that takes the lock in
 * its own process after making itself not dumpable. Any other process of this user's
 * (`uid`; anyone's, when that can't be told) that still exists but can't be read counts as
 * holding it (an LSM's denial, say), as does a `proc` that can't be listed. Off Linux, where there
 * is no such `/proc`, everything counts as open.
 */
export function liveOpenCheck(
  proc = '/proc',
  fs: FdReader = NODE_FD,
  uid: number | null = process.getuid?.() ?? null,
  platform: NodeJS.Platform = process.platform,
): OpenCheck {
  if (platform !== 'linux') return () => true;
  return (file) => {
    const mine = procCreds(fs, join(proc, 'self'));
    const name = `/${basename(file.path)}`;
    /**
     * Whether a process that can't be read may be left out: another user's, or one of this user's
     * the kernel hides from this process by design (`hiddenByKernel`).
     */
    const ignorable = (at: string): boolean =>
      othersProcess(fs, at, uid) || hiddenByKernel(fs, at, uid, mine);
    /** One fd table: holds the file, does not, lists no fd, gone, or not read. */
    const holds = (fdDir: string): 'yes' | 'no' | 'empty' | 'gone' | 'failed' => {
      let fds: string[];
      try {
        fds = fs.list(fdDir);
      } catch (err) {
        return gone(err) ? 'gone' : 'failed';
      }
      if (fds.length === 0) return 'empty';
      for (const fd of fds) {
        const at = join(fdDir, fd);
        try {
          const text = fs.link(at);
          // Only a file of its name is `stat`ed: no other fd's file system is ever asked.
          if (text !== file.path && !text.endsWith(name)) continue;
          const id = fs.id(at);
          if (id.dev === file.dev && id.ino === file.ino) return 'yes';
        } catch (err) {
          // Closed meanwhile; anything else leaves the table unread.
          if (!gone(err)) return 'failed';
        }
      }
      return 'no';
    };
    let pids: string[];
    try {
      pids = fs.list(proc);
    } catch {
      return true;
    }
    for (const n of pids) {
      if (!/^\d+$/.test(n)) continue;
      const at = join(proc, n);
      const own = holds(join(at, 'fd'));
      if (own === 'yes') return true;
      if (own === 'no') continue;
      let tids: string[];
      try {
        tids = fs.list(join(at, 'task'));
      } catch (err) {
        if (gone(err) || ignorable(at)) continue;
        return true;
      }
      let read = false;
      let live = false;
      for (const t of tids) {
        const r = holds(join(at, 'task', t, 'fd'));
        if (r === 'yes') return true;
        if (r === 'no') {
          read = true;
          break;
        }
        if (r === 'failed' && !deadThread(fs, join(at, 'task', t))) live = true;
      }
      if (!read && live && !ignorable(at)) return true;
    }
    return false;
  };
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
 *
 * `cwd` must be the checkout's root, as Tacet's sessions are (a Worker's worktree, a repo's top
 * directory): only `<cwd>/.git` is read. From a subdirectory none is found, so a git dir outside
 * that subdirectory is not a path the session writes, and the narrowing may deny it (a commit then
 * fails with "Read-only file system") or a toolchain re-open may cover it.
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
 * the temp root, where a sandboxed command or any process of the user's can write (#390), so it is
 * checked: every directory absolute and every `before` entry a name its list has; its HOME the
 * sweeping adapter's own (`home`, compared after symlinks; none on both sides, or the same); the
 * checkout and HOME real directories (never a symlink, nor reached through one); and its ancestors
 * recomputed from the checkout and HOME as at the start (`residueDirs`), each taking the recorded
 * `before` only when the record has that dir (a dir it names that is not one of them is ignored,
 * one it lacks is skipped). Still trusted: the checkout path (any real directory) and every
 * `before` snapshot. So a forged record naming a dead host can make the sweep remove entries that
 * were there before but are empty, of the listed names only (never one with content, a link, or one
 * behind a symlinked parent), in HOME, in any real directory it names as the checkout (and an empty
 * `.git` there), in that directory's ancestors (below HOME, or below `/` outside it) and in its
 * main checkout. Moving the record out of the sandbox's write roots is tracked with #393. Its
 * `configLockDir` (#395) is taken only when it is the checkout's common git dir worked out again
 * (`gitCommonDir`), or, once the checkout is gone, when it is a git common dir that still lists a
 * linked worktree at the recorded checkout (`namesGoneWorktree`; then the record yields that lock
 * and nothing else). That only narrows a forged record so far: a `.git` file planted in any
 * directory the user can write names, through its `gitdir` and that dir's `commondir`, any
 * directory as the common git dir (and a planted `HEAD`, `objects/`, `refs/` and
 * `worktrees/<name>/gitdir` satisfy the second rule). So a forged record naming a dead host can
 * also make the sweep remove an empty, read-only, regular `config.lock` of this user's that no live
 * process has open or holds as a mount point (`removeSandboxConfigLock`), in any directory the user
 * can write.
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
  if (!cwd) return undefined;
  let h: ResidueDir | undefined;
  if (rec.home !== undefined) {
    h = dir(rec.home, HOME_PLACEHOLDERS);
    if (!h || home === undefined || h.dir !== realOr(home) || !isRealDir(h.dir)) return undefined;
  } else if (home !== undefined) return undefined;
  const lockDir = rec.configLockDir;
  if (lockDir !== undefined && (typeof lockDir !== 'string' || !isAbsolute(lockDir))) {
    return undefined;
  }
  // The checkout is gone: only its repo's `config.lock`, where that repo still names it (#395).
  if (!exists(cwd.dir)) {
    if (lockDir === undefined || !namesGoneWorktree(lockDir, cwd.dir)) return undefined;
    return { cwd: cwd.dir, before: cwd.before, configLockDir: lockDir };
  }
  if (!isRealDir(cwd.dir)) return undefined;
  const r: SandboxResidue = { cwd: cwd.dir, before: cwd.before };
  if (rec.gitMissing === true) r.gitMissing = true;
  if (h) r.home = h;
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
  if (lockDir !== undefined && lockDir === gitCommonDir(r.cwd)) r.configLockDir = lockDir;
  return r;
}

/**
 * Whether `gitDir` is a repo's common git dir that still lists the linked worktree once checked
 * out at `cwd`, now gone (#395): a real directory with `HEAD`, `objects/` and `refs/` (none a
 * link) and a `worktrees/<name>/gitdir` that names `cwd/.git` (or `cwd`), as written or with its
 * parent's symlinks resolved. `git worktree remove` and `git worktree prune` take that entry away,
 * and a main checkout's own `.git` goes with it, so none of those is found.
 */
export function namesGoneWorktree(gitDir: string, cwd: string): boolean {
  if (!isRealDir(gitDir)) return false;
  try {
    if (!lstatSync(join(gitDir, 'HEAD')).isFile()) return false;
    if (!lstatSync(join(gitDir, 'objects')).isDirectory()) return false;
    if (!lstatSync(join(gitDir, 'refs')).isDirectory()) return false;
    const wanted = new Set([cwd, join(cwd, '.git')]);
    const worktrees = join(gitDir, 'worktrees');
    if (!lstatSync(worktrees).isDirectory()) return false;
    for (const name of readdirSync(worktrees)) {
      const file = join(worktrees, name, 'gitdir');
      try {
        const st = lstatSync(file);
        if (!st.isFile() || st.size > 4096) continue;
        const named = readFileSync(file, 'utf8').trim();
        if (!named) continue;
        const at = resolve(join(worktrees, name), named);
        if (wanted.has(at) || wanted.has(join(realOr(dirname(at)), basename(at)))) return true;
      } catch {
        // Unreadable: not this one.
      }
    }
    return false;
  } catch {
    return false;
  }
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
