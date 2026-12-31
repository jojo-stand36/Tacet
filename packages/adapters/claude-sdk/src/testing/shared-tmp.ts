/**
 * Test-run helper for #424: holds the entries that Claude Code's Linux sandbox write-denies in each
 * ancestor of a session's cwd, in the temp dir that every test session's cwd shares, for as long
 * as a test run lasts.
 *
 * Claude Code 2.1.319 write-denies `.claude/{agents,commands,…}` and `.mcp.json` in every ancestor
 * of the cwd (`ANCESTOR_PLACEHOLDERS`, #391). Where one is missing in a dir the sandbox can write,
 * bubblewrap creates an empty mount point for it on the host, and Claude Code deletes it after the
 * command. Claude Code counts its live sandboxes per process only. An entry that exists is passed
 * as `--ro-bind <path> <path>`. So a session in another process that builds its bubblewrap
 * arguments while one of these mount points exists fails its command at once when the entry is
 * deleted before bubblewrap mounts it ("bwrap: Can't find source path …"), and Tacet's own residue
 * removal can delete such entries the same way. Test files run in parallel processes with their cwds
 * under the one temp dir, so their sessions failed each other's commands on CI, where `/tmp`
 * starts empty. While these entries exist, sessions only bind them: none creates or deletes one.
 *
 * Runs on one machine can overlap (two worktrees' suites, say), so each run that holds entries
 * leaves a record in a holders dir in the temp dir, and only the last run out removes what any run
 * made, by the rule the adapters use for a session's residue. A run that died leaves its record,
 * and a later run's end removes what it made; what the last run out can't remove (a live process
 * mounts it) stays named in a record for the next run's end. The gaps left: a run that starts while
 * another one's end is removing the entries runs without them; runs of different users count
 * apart, so one user's last run out can remove entries another user's run binds; a temp dir under
 * the developer's HOME is held in alone, not the developer's own dirs above it, so the race stays
 * there; and sessions that run at once under a dir of their own below the temp dir (Workers in
 * sibling worktrees of one test) still race in that dir (#425).
 */

import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import {
  ANCESTOR_PLACEHOLDERS,
  liveMountCheck,
  type MountCheck,
  removeSandboxPlaceholders,
} from '../placeholders.js';

/**
 * The entries to hold, parents first: `ANCESTOR_PLACEHOLDERS` less `.claude/.cc-writes`, which
 * Claude Code makes in a main checkout but does not deny.
 */
export const HELD_ANCESTOR_ENTRIES: readonly string[] = ANCESTOR_PLACEHOLDERS.filter(
  (p) => p !== '.claude/.cc-writes',
).reverse();

/**
 * The dirs every test session's cwd has as ancestors: the temp dir's real path and each dir above
 * it, nearest first, up to but not including `/` (never a write root). A temp dir under the
 * developer's own HOME alone: the dirs above it are theirs. Empty if either can't be resolved, or
 * the temp dir is HOME.
 */
export function sharedTempDirs(tmp: string = tmpdir(), home: string = homedir()): string[] {
  let at: string;
  let homeAt: string;
  try {
    at = realpathSync(tmp);
    homeAt = realpathSync(home);
  } catch {
    return [];
  }
  if (at === homeAt) return [];
  if (at.startsWith(`${homeAt}${sep}`)) return [at];
  const dirs: string[] = [];
  for (let d = at; d !== dirname(d); d = dirname(d)) dirs.push(d);
  return dirs;
}

/** What `holdAncestorEntries` made, and how to give it up. */
export interface HeldEntries {
  /** The entries this run created, by absolute path. */
  created: string[];
  /**
   * Give up this run's hold. If no other run still holds, remove every entry any run made (this
   * one, ones that ended, ones that died), as the adapters remove a session's residue
   * (`removeSandboxPlaceholders`): only while still empty, never behind a link, never one that is
   * a mount point in a live process's mount namespace. What stays is named in a record for the
   * next run's end. Returns what it removed.
   */
  release(mounted?: MountCheck): string[];
}

export interface HoldOptions {
  platform?: NodeJS.Platform;
  /** The holders dir: by default `.tacet-held-entries-<uid>` in the first of the dirs. */
  holders?: string;
  /** This run's process id and start time (`/proc/<pid>/stat`), so a reused pid is told apart. */
  pid?: number;
  start?: string;
  /** Whether the run that left a record is still alive. */
  alive?: (pid: number, start: string) => boolean;
}

/** A run's record in the holders dir, `<pid>-<id>.json`: one per hold, so no two runs share one. */
interface HolderRecord {
  pid: number;
  /** Empty where it is not known (or in a record of the first cut of this helper). */
  start: string;
  holding: boolean;
  created: string[];
}

/**
 * Creates, in each dir of `dirs` that is a real directory, the entries of `HELD_ANCESTOR_ENTRIES`
 * it lacks, as bubblewrap leaves them: `.claude` an empty directory, the rest empty 0444 files.
 * Nothing inside a `.claude` that is not a real directory of this user's, and nothing that can't
 * be made (no write access). Linux only; elsewhere the sandbox makes no such mount points. Nothing
 * either if the holders dir can't be used (not a real directory of this user's).
 */
export function holdAncestorEntries(dirs: readonly string[], opts: HoldOptions = {}): HeldEntries {
  const platform = opts.platform ?? process.platform;
  const uid = process.getuid?.();
  const first = dirs[0];
  const nothing: HeldEntries = { created: [], release: () => [] };
  if (platform !== 'linux' || uid === undefined || first === undefined) return nothing;
  const holders = opts.holders ?? join(first, `.tacet-held-entries-${uid}`);
  const pid = opts.pid ?? process.pid;
  const start = opts.start ?? startOf(pid) ?? '';
  const alive = opts.alive ?? isAlive;
  try {
    mkdirSync(holders, { mode: 0o700 });
  } catch {
    // There already, or not to be made: checked next.
  }
  if (!ownDir(holders, uid)) return nothing;
  const own = `${pid}-${randomBytes(6).toString('hex')}.json`;
  const created: string[] = [];
  const record = (holding: boolean, about?: string) =>
    writeRecord(holders, own, {
      pid,
      start,
      holding,
      created: [...created, ...(about === undefined ? [] : [about])],
    });
  for (const dir of dirs) {
    if (!realDir(dir)) continue;
    for (const p of HELD_ANCESTOR_ENTRIES) {
      const full = join(dir, p);
      if (p.startsWith('.claude/') && !ownDir(join(dir, '.claude'), uid)) continue;
      if (exists(full)) continue;
      // Named before it is made, so a run that dies meanwhile still names it.
      record(true, full);
      try {
        if (p === '.claude') mkdirSync(full, { mode: 0o755 });
        else {
          writeFileSync(full, '', { flag: 'wx', mode: 0o444 });
          chmodSync(full, 0o444);
        }
        created.push(full);
      } catch {
        // Made meanwhile, or not ours to make.
      }
    }
  }
  record(true);
  return {
    created,
    release: (mounted = liveMountCheck()) => {
      // This run's hold ends before it looks at the others: of two runs ending at once, the one
      // that looks last removes the entries.
      record(false);
      const records = readRecords(holders);
      if (records.some((r) => r.file !== own && r.holding && alive(r.pid, r.start))) return [];
      // Only as this helper makes them (an empty 0444 file, an empty dir), behind no link.
      const made = new Set(records.flatMap((r) => r.created).filter((p) => asMade(p)));
      const removed = dirs.flatMap((dir) => {
        // Only the listed names, only in these dirs, children before their parents.
        const names = ANCESTOR_PLACEHOLDERS.filter((p) => made.has(join(dir, p)));
        return removeSandboxPlaceholders(dir, new Set(), names, mounted).map((p) => join(dir, p));
      });
      // Still ours to remove later: an empty file kept (a live mount), or a dir that holds only
      // such files. One that someone wrote is theirs now, and is not named again.
      const left = [...made].filter((p) => !removed.includes(p));
      const files = left.filter((p) => emptyFile(p));
      const kept = [
        ...files,
        ...left.filter(
          (p) => realDir(p) && listQuietly(p).every((c) => files.includes(join(p, c))),
        ),
      ];
      // The records read, and no other: a run that started meanwhile keeps its own.
      for (const r of records) {
        unlinkQuietly(join(holders, r.file));
        unlinkQuietly(join(holders, `${r.file}.tmp`));
      }
      if (kept.length > 0) {
        writeRecord(holders, own, { pid, start, holding: false, created: kept });
        return removed;
      }
      try {
        rmdirSync(holders);
      } catch {
        // Another run's record came meanwhile.
      }
      return removed;
    },
  };
}

function writeRecord(holders: string, file: string, r: HolderRecord): void {
  const to = join(holders, file);
  try {
    writeFileSync(`${to}.tmp`, JSON.stringify(r), { mode: 0o600 });
    renameSync(`${to}.tmp`, to);
  } catch {
    // Unwritable now: what this run made is then left for a later run's records to miss.
  }
}

function readRecords(holders: string): (HolderRecord & { file: string })[] {
  const out: (HolderRecord & { file: string })[] = [];
  for (const file of listQuietly(holders)) {
    if (!/^\d+(-[0-9a-f]+)?\.json$/.test(file)) continue;
    try {
      const r = JSON.parse(readFileSync(join(holders, file), 'utf8')) as Partial<HolderRecord>;
      if (
        typeof r.pid === 'number' &&
        (file === `${r.pid}.json` || file.startsWith(`${r.pid}-`)) &&
        typeof r.holding === 'boolean' &&
        Array.isArray(r.created) &&
        r.created.every((p) => typeof p === 'string')
      ) {
        const start = typeof r.start === 'string' ? r.start : '';
        out.push({ file, pid: r.pid, start, holding: r.holding, created: r.created });
      }
    } catch {
      // Being written, or not a record.
    }
  }
  return out;
}

/** A process's start time, field 22 of `/proc/<pid>/stat` (after the parenthesised name). */
function startOf(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch {
    return undefined;
  }
}

/**
 * The run is alive: its pid runs, and, where both start times can be read, started then. Without
 * `/proc`, by `kill(pid, 0)` alone (a pid another user's process has counts as alive).
 */
function isAlive(pid: number, start: string): boolean {
  const now = startOf(pid);
  if (now !== undefined) return start === '' || now === start;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function listQuietly(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function unlinkQuietly(p: string): void {
  try {
    unlinkSync(p);
  } catch {
    // Gone already.
  }
}

function emptyFile(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isFile() && st.size === 0;
  } catch {
    return false;
  }
}

/**
 * An entry as this helper makes it, with a real directory above it: an empty 0444 file, or a
 * directory. Anything else under a listed name (one another tool made after a run named it and
 * died) is left alone.
 */
function asMade(p: string): boolean {
  if (!realDir(dirname(p))) return false;
  try {
    const st = lstatSync(p);
    return st.isDirectory() || (st.isFile() && st.size === 0 && (st.mode & 0o777) === 0o444);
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

function realDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

/** A real directory (not a link) owned by `uid`, so no other user can swap it in a sticky dir. */
function ownDir(p: string, uid: number): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && st.uid === uid;
  } catch {
    return false;
  }
}
