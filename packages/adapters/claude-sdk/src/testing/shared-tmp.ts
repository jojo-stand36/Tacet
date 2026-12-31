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
 */
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  ANCESTOR_PLACEHOLDERS,
  liveMountCheck,
  type MountCheck,
  placeholderSnapshot,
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
 * (where the temp dir is under it: their files are left alone). Empty if either can't be resolved.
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

/** What `holdAncestorEntries` made, and how to remove it again. */
export interface HeldEntries {
  /** The entries it created, by absolute path. */
  created: string[];
  /**
   * Remove the entries of `HELD_ANCESTOR_ENTRIES` that were not there before, as the adapters
   * remove a session's residue (`removeSandboxPlaceholders`): only while still empty, never one
   * that is a mount point in a live process's mount namespace. Returns what it removed.
   */
  release(mounted?: MountCheck): string[];
}

/**
 * Creates, in each dir of `dirs` that is a real directory, the entries of `HELD_ANCESTOR_ENTRIES`
 * it lacks, as bubblewrap leaves them: `.claude` an empty directory, the rest empty read-only
 * files. One that can't be made (no write access, a `.claude` that is not a real directory) is
 * left out. Linux only; elsewhere the sandbox makes no such mount points, and nothing is made.
 */
export function holdAncestorEntries(
  dirs: readonly string[],
  platform: NodeJS.Platform = process.platform,
): HeldEntries {
  const before = new Map<string, Set<string>>();
  const created: string[] = [];
  if (platform === 'linux') {
    for (const dir of dirs) {
      if (!realDir(dir)) continue;
      before.set(dir, placeholderSnapshot(dir, ANCESTOR_PLACEHOLDERS));
      for (const p of HELD_ANCESTOR_ENTRIES) {
        const full = join(dir, p);
        // Never inside a `.claude` that is a link or a file.
        if (p.startsWith('.claude/') && !realDir(join(dir, '.claude'))) continue;
        try {
          if (p === '.claude') mkdirSync(full, { mode: 0o755 });
          else writeFileSync(full, '', { flag: 'wx', mode: 0o444 });
          created.push(full);
        } catch {
          // There already, or not ours to make.
        }
      }
    }
  }
  return {
    created,
    release: (mounted = liveMountCheck()) =>
      [...before].flatMap(([dir, had]) =>
        removeSandboxPlaceholders(dir, had, ANCESTOR_PLACEHOLDERS, mounted).map((p) =>
          join(dir, p),
        ),
      ),
  };
}

function realDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}
