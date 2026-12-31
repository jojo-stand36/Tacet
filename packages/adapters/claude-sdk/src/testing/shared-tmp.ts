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
 * removal deletes such entries the same way. Test files run in parallel processes with their cwds
 * under the one temp dir, so their sessions failed each other's commands on CI, where `/tmp`
 * starts empty. While these entries exist, sessions only bind them: none creates or deletes one.
 *
 * Runs on one machine can overlap (two worktrees' suites, say), so each run that holds entries
 * leaves a record in a holders dir in the temp dir, and only the last run out removes what any run
 * made, by the rule the adapters use for a session's residue. A run that died leaves its record,
 * and a later run's end removes what it made. The gaps left: a run that starts while another one's
 * end is removing the entries runs without them; a temp dir under the developer's HOME has HOME
 * and the dirs above it left alone (they are the developer's own), so the race stays there.
 */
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
import { dirname, join } from 'node:path';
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
 * it, nearest first, up to but not including `/` (never a write root) and the developer's own HOME
 * (where the temp dir is under it). Empty if either can't be resolved.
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
  const dirs: string[] = [];
  for (let d = at; d !== dirname(d) && d !== homeAt; d = dirname(d)) dirs.push(d);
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
   * a mount point in a live process's mount namespace. Returns what it removed.
   */
  release(mounted?: MountCheck): string[];
}

export interface HoldOptions {
  platform?: NodeJS.Platform;
  /** The holders dir: by default `.tacet-held-entries-<uid>` in the first of the dirs. */
  holders?: string;
  /** This run's id in the holders dir. */
  pid?: number;
  /** Whether a run that left a record is still alive. */
  alive?: (pid: number) => boolean;
}

/** A run's record in the holders dir. */
interface HolderRecord {
  pid: number;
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
  const alive = opts.alive ?? isAlive;
  try {
    mkdirSync(holders, { mode: 0o700 });
  } catch {
    // There already, or not to be made: checked next.
  }
  if (!ownDir(holders, uid)) return nothing;
  const created: string[] = [];
  const record = (holding: boolean) =>
    writeRecord(holders, { pid, holding, created } satisfies HolderRecord);
  // Recorded first, so a run that dies while making them still names what it made.
  record(true);
  for (const dir of dirs) {
    if (!realDir(dir)) continue;
    for (const p of HELD_ANCESTOR_ENTRIES) {
      const full = join(dir, p);
      if (p.startsWith('.claude/') && !ownDir(join(dir, '.claude'), uid)) continue;
      try {
        if (p === '.claude') mkdirSync(full, { mode: 0o755 });
        else {
          writeFileSync(full, '', { flag: 'wx', mode: 0o444 });
          chmodSync(full, 0o444);
        }
        created.push(full);
      } catch {
        // There already, or not ours to make.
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
      if (records.some((r) => r.pid !== pid && r.holding && alive(r.pid))) return [];
      const made = new Set(records.flatMap((r) => r.created));
      const removed = dirs.flatMap((dir) => {
        // Only the listed names, only in these dirs, children before their parents.
        const names = ANCESTOR_PLACEHOLDERS.filter((p) => made.has(join(dir, p)));
        return removeSandboxPlaceholders(dir, new Set(), names, mounted).map((p) => join(dir, p));
      });
      for (const r of records) unlinkQuietly(join(holders, `${r.pid}.json`));
      try {
        rmdirSync(holders);
      } catch {
        // Another run's record came meanwhile.
      }
      return removed;
    },
  };
}

function writeRecord(holders: string, r: HolderRecord): void {
  const to = join(holders, `${r.pid}.json`);
  try {
    writeFileSync(`${to}.tmp`, JSON.stringify(r), { mode: 0o600 });
    renameSync(`${to}.tmp`, to);
  } catch {
    // Unwritable now: this run's entries are then left for a later run's records to miss.
  }
}

function readRecords(holders: string): HolderRecord[] {
  let names: string[];
  try {
    names = readdirSync(holders);
  } catch {
    return [];
  }
  const out: HolderRecord[] = [];
  for (const n of names) {
    if (!/^\d+\.json$/.test(n)) continue;
    try {
      const r = JSON.parse(readFileSync(join(holders, n), 'utf8')) as Partial<HolderRecord>;
      if (
        typeof r.pid === 'number' &&
        `${r.pid}.json` === n &&
        typeof r.holding === 'boolean' &&
        Array.isArray(r.created) &&
        r.created.every((p) => typeof p === 'string')
      ) {
        out.push({ pid: r.pid, holding: r.holding, created: r.created });
      }
    } catch {
      // Being written, or not a record.
    }
  }
  return out;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function unlinkQuietly(p: string): void {
  try {
    unlinkSync(p);
  } catch {
    // Gone already.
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
