import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import {
  liveMountCheck,
  type MountCheck,
  removeSandboxResidue,
  residueFromRecord,
  residueRecord,
  type SandboxResidue,
} from './placeholders.js';

/**
 * Where Claude Code's Linux sandbox may write and leave placeholders, and how Tacet keeps that
 * out of shared directories (#326; capability matrix, "Sandbox temp dir and placeholders (#326)",
 * Claude Code 2.1.319). The sandbox's write roots are the session's cwd and
 * `<CLAUDE_CODE_TMPDIR or TMPDIR>/claude-<uid>` (plus added dirs); it plants `.claude/...`
 * placeholders in each, and pins a `.git` skeleton where a `.git` directory already is.
 */

/**
 * Refuse a Claude session whose cwd is a shared directory or contains one: `/`, HOME, `/tmp`, the
 * temp dir (`os.tmpdir()`, `$TMPDIR`). The sandbox makes its cwd a write root and leaves
 * placeholders there, where every user of the machine would find them (a stray `/tmp/.git`
 * makes every path under `/tmp` look like a repo, #326). Compared after symlinks.
 */
export function refuseSharedCwd(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
  /** The HOME the session itself runs with, when it differs from `env`'s. */
  sessionHome?: string,
): void {
  const at = realPath(cwd);
  const shared = new Set(
    ['/', '/tmp', tmpdir(), env.TMPDIR, env.HOME, sessionHome, homedir()]
      .filter((p): p is string => typeof p === 'string' && p !== '' && isAbsolute(p))
      .map(realPath),
  );
  for (const dir of shared) {
    // The cwd is that directory, or one above it (whose write root would hold it).
    const rel = relative(at, dir);
    if (rel === '' || (rel.split(sep)[0] !== '..' && !isAbsolute(rel))) {
      throw new Error(
        `refusing a Claude session in ${at}: its sandbox writes placeholders into its working directory, which must not be (or contain) ${dir} (#326)`,
      );
    }
  }
}

/**
 * `p` after symlinks, also when it does not exist (yet): the deepest ancestor that exists is
 * resolved and the rest appended. A HOME or TMPDIR that is not there still compares in the same
 * form as a cwd that is (on macOS `/home` is `/System/Volumes/Data/home`, `/tmp` `/private/tmp`).
 */
function realPath(p: string): string {
  let at = resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(at), ...rest);
    } catch {
      const up = dirname(at);
      if (up === at) return resolve(p);
      rest.unshift(basename(at));
      at = up;
    }
  }
}

/**
 * Name of the private temp dirs Tacet makes for Claude sessions: `tacet-c-` and mkdtemp's six; a
 * dot first for one made in HOME, for a session that may run Bash (#393).
 */
const PREFIX = 'tacet-c-';
const NAME = /^tacet-c-[A-Za-z0-9]{6}$/;
const HIDDEN_NAME = /^\.tacet-c-[A-Za-z0-9]{6}$/;

/**
 * The longest `<T>/claude-<uid>` Claude Code uses as its sandbox TMPDIR: past it, it falls back
 * to the shared `os.tmpdir()/claude-<uid>` with only a log line (`hNr=44`, an AF_UNIX path limit;
 * capability matrix row #326).
 */
export const CLAUDE_TMP_BUDGET = 44;

/**
 * The suffix of the file beside a narrowed session's private dir (`<dir>.env`) that its
 * `CLAUDE_ENV_FILE` names (#399): removed with the dir, and by the sweep once the dir is gone.
 */
export const CLAUDE_TMP_ENV = '.env';

/**
 * Who made a private temp dir: the host process, in this PID namespace; and what the session's
 * sandbox may leave elsewhere and what was there before it started, so that the sweep can remove
 * it for a host that died (#391).
 */
interface TmpOwner {
  host: number;
  ns: string;
  residue?: SandboxResidue;
  /** Its residue reads back, but only for another HOME than the sweeping adapter's. */
  otherHome?: boolean;
}

function pidNamespace(): string {
  try {
    return readlinkSync('/proc/self/ns/pid');
  } catch {
    return '';
  }
}

/** Whether `pid` still runs. Unknown counts as running. */
function running(pid: number): boolean {
  if (!Number.isInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function uid(): number | undefined {
  return process.getuid?.();
}

/**
 * A private temp dir for one Claude session, for both `TMPDIR` and `CLAUDE_CODE_TMPDIR` (#326):
 * a fresh 0700 `tacet-c-XXXXXX` under `root` (the temp dir), with an owner record beside it for
 * the sweep. Claude Code then keeps its own files and sandbox placeholders in
 * `<dir>/claude-<uid>`, apart from every other session's. No dir on any platform but Linux, where
 * this was not verified; none, with a warning, when that path would be longer than Claude's
 * budget (it would fall back to the shared dir anyway). `residue`, the session's snapshot, goes
 * into the owner record, for the sweep to remove what a session whose host died left (#391).
 * `hidden` names it `.tacet-c-XXXXXX`, for one made in HOME (#393); then the warning says so.
 */
export function makeClaudeTmpdir(
  root = tmpdir(),
  platform: NodeJS.Platform = process.platform,
  residue?: SandboxResidue,
  hidden = false,
): { dir?: string; warning?: string } {
  if (platform !== 'linux') return {};
  const prefix = hidden ? `.${PREFIX}` : PREFIX;
  const probe = join(root, `${prefix}XXXXXX`, `claude-${uid() ?? 0}`);
  if (Buffer.byteLength(probe) > CLAUDE_TMP_BUDGET) {
    return {
      warning: hidden
        ? `HOME ${root} is too long for a private Claude temp dir there (${probe} is over ${CLAUDE_TMP_BUDGET} bytes) (#393)`
        : `temp dir ${root} is too long for a private Claude temp dir (${probe} is over ${CLAUDE_TMP_BUDGET} bytes): this session shares ${join(root, `claude-${uid() ?? 0}`)} with other Claude sessions (#326)`,
    };
  }
  const dir = mkdtempSync(join(root, prefix));
  try {
    chmodSync(dir, 0o700);
    const tmp = `${dir}.owner.${process.pid}`;
    const record = {
      host: process.pid,
      ns: pidNamespace(),
      ...(residue ? { residue: residueRecord(residue) } : {}),
    };
    writeFileSync(tmp, JSON.stringify(record), {
      mode: 0o600,
      flag: 'wx',
    });
    renameSync(tmp, `${dir}.owner`);
  } catch (err) {
    rmSync(`${dir}.owner.${process.pid}`, { force: true });
    releaseClaudeTmpdir(dir);
    throw err;
  }
  return { dir };
}

/** A session's residue and private temp dir, as a close leaves them for a later try (#391). */
export interface HeldResidue {
  residue?: SandboxResidue | undefined;
  tmpDir?: string | undefined;
  /** A narrowed session's second private dir, in HOME (#393): released with `tmpDir`. */
  sandboxTmpDir?: string | undefined;
  /**
   * What an earlier try kept (its `skipped`, in `removeSandboxResidue`'s form): the only entries a
   * later try removes, so an empty entry of a listed name made since that try is never taken for
   * the session's. Absent: the whole snapshot (the first try, at close).
   */
  skipped?: readonly string[] | undefined;
}

/**
 * For each session (one closing, and those an earlier close kept): remove what its sandbox left
 * (`removeSandboxResidue`; for a kept session only the entries it kept, `skipped`) and, once
 * nothing of it is held as a mount point and no mount point lies inside its private temp dirs,
 * those dirs and their records (#391, #393). The adapters call it at each close and at each start
 * (before the new session's snapshot): a kept session's record names this host, which still runs, so no sweep
 * removes it while the adapter lives. `mountCheck` gives one check for the whole call, which reads
 * the mount tables once, and only if some session has something to remove or a dir to release.
 * `onUnknown` is told when the mount tables could not be read (so everything was kept). Returns the
 * sessions still held, for the next try. Never throws.
 */
export function releaseSessionResidue(
  sessions: readonly HeldResidue[],
  mountCheck: () => MountCheck = () => liveMountCheck(),
  onUnknown?: () => void,
): HeldResidue[] {
  let check: MountCheck | undefined;
  const kept: HeldResidue[] = [];
  for (const s of sessions) {
    let skipped: readonly string[] = [];
    let held = false;
    try {
      check ??= mountCheck();
      if (s.residue && s.skipped?.length !== 0) {
        const only = s.skipped === undefined ? undefined : new Set(s.skipped);
        skipped = removeSandboxResidue(s.residue, check, only).skipped;
        held = skipped.length > 0;
      }
      const dirs = [s.tmpDir, s.sandboxTmpDir].filter((d): d is string => d !== undefined);
      // A mount point inside one, or its env file one (#399): a sandboxed command still runs.
      const c = check;
      if (!held && dirs.some((d) => mountedUnder(c, d) || envMounted(c, d))) held = true;
      if (!held) for (const d of dirs) releaseClaudeTmpdir(d);
    } catch {
      // Kept for the next try, as it was: it only ever leaves an empty entry in place.
      kept.push(s);
      continue;
    }
    if (held) {
      kept.push({ residue: s.residue, tmpDir: s.tmpDir, sandboxTmpDir: s.sandboxTmpDir, skipped });
    }
  }
  if (check?.unknown?.()) onUnknown?.();
  return kept;
}

/** Whether a mount point lies inside `dir` (by its real path), as `check` tells. Unknown: yes. */
function mountedUnder(check: MountCheck, dir: string): boolean {
  if (!check.under) return false;
  let at: string;
  try {
    at = realpathSync(dir);
  } catch {
    // Gone: nothing can be mounted in it.
    return false;
  }
  return check.under(at);
}

/** Whether the env file beside `dir` (#399) is a mount point, as `check` tells. */
function envMounted(check: MountCheck, dir: string): boolean {
  let at: string;
  try {
    at = realpathSync(dir);
  } catch {
    return false;
  }
  return check(`${at}${CLAUDE_TMP_ENV}`);
}

/**
 * Remove a private temp dir, read-only placeholders included, then the env file beside it (#399)
 * and its record. Never throws.
 */
export function releaseClaudeTmpdir(dir: string): void {
  removeTree(dir);
  if (existsSync(dir)) return;
  for (const beside of [CLAUDE_TMP_ENV, '.owner']) {
    try {
      rmSync(`${dir}${beside}`, { force: true });
    } catch {
      // Left for the sweep: a file whose dir is gone.
    }
  }
}

/**
 * `rm -r` that never follows a symlink, making read-only directories writable first. The unlock
 * pass checks each entry with `lstat` before it chmods and lists it, so it is safe while nothing
 * else writes in the tree; a writer swapping a directory for a link in between could make it
 * chmod a directory of the user's elsewhere (never remove one: `rmSync` does not follow links).
 */
function removeTree(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // Below: unlock and retry.
  }
  const unlock = (d: string): void => {
    try {
      if (!lstatSync(d).isDirectory()) return;
      chmodSync(d, 0o700);
      for (const name of readdirSync(d)) unlock(join(d, name));
    } catch {
      // Not ours to fix; the retry below leaves it.
    }
  };
  unlock(dir);
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Left behind.
  }
}

/**
 * The owner record of `dir`: only a regular file of this user's, never through a link. Its
 * residue is checked against `home`, the sweeping adapter's HOME (`residueFromRecord`); one that
 * would read back with its own recorded HOME instead is marked `otherHome`.
 */
function readOwner(
  dir: string,
  me: number | undefined,
  home: string | undefined,
): TmpOwner | undefined {
  try {
    const st = lstatSync(`${dir}.owner`);
    if (!st.isFile() || st.nlink !== 1 || (me !== undefined && st.uid !== me)) return undefined;
    const o = JSON.parse(readFileSync(`${dir}.owner`, 'utf8')) as {
      host?: unknown;
      ns?: unknown;
      residue?: unknown;
    };
    if (typeof o.host !== 'number' || !Number.isInteger(o.host) || typeof o.ns !== 'string') {
      return undefined;
    }
    const residue = o.residue === undefined ? undefined : residueFromRecord(o.residue, home);
    // Refused only for its HOME: the adapter whose sessions run with that HOME can still clean it.
    const otherHome =
      o.residue !== undefined && !residue && residueFromRecord(o.residue, recordHome(o.residue));
    return {
      host: o.host,
      ns: o.ns,
      ...(residue ? { residue } : {}),
      ...(otherHome ? { otherHome: true } : {}),
    };
  } catch {
    return undefined;
  }
}

/** The HOME a residue record names, if it names one. */
function recordHome(residue: unknown): string | undefined {
  const dir = (residue as { home?: { dir?: unknown } | null } | null)?.home?.dir;
  return typeof dir === 'string' ? dir : undefined;
}

/**
 * Remove the private temp dirs under `root` that hosts killed before they could clean up left:
 * only a real directory (never a symlink) named `tacet-c-XXXXXX` (with `hidden`,
 * `.tacet-c-XXXXXX`, as made in HOME for a session that may run Bash, #393: each sweep matches
 * one name only), owned by this user, whose owner
 * record names a host in this PID namespace that is gone. A dir with no readable record, from
 * another namespace (or where either namespace is unknown), or whose host still runs is kept,
 * whatever its age. Only the host is checked: a Claude Code process that outlived its host (#127)
 * may still be writing in a dir this removes. Before the dir goes, what that session's sandbox
 * left in its checkout, the checkout's ancestors, the main checkout and HOME, as its record
 * names, is removed by the rule of `removeSandboxResidue` (#391): a session whose host died never
 * closed, so its close never did. The record is checked first (`residueFromRecord`: `home` is the
 * HOME the sweeping adapter's sessions run with, which must be the record's). A residue that would
 * pass but for its HOME keeps the dir and record, for the adapter whose sessions run with that
 * HOME (a record with no HOME and a sweeper with one, or the reverse, alike); any other residue
 * that does not pass is left alone and the dir goes. When an entry is kept because a sandboxed
 * command still holds it as a mount point, or a mount point lies inside the dir, the dir and its
 * record stay too, for a later sweep. The mount tables are read once for the whole sweep
 * (`mountCheck`), and only if some dir is to go; `onUnknown` is told when they could not be read
 * (so every such dir was kept). A record or env file whose dir is gone goes too. Returns how many dirs were
 * removed; never throws.
 */
export function sweepClaudeTmpdirs(
  root = tmpdir(),
  home?: string,
  /** A check of which paths a live process holds as mount points; the live mount tables. */
  mountCheck: () => MountCheck = () => liveMountCheck(),
  onUnknown?: () => void,
  /** Sweep `.tacet-c-XXXXXX` (the dirs made in HOME, #393) instead of `tacet-c-XXXXXX`. */
  hidden = false,
): number {
  const prefix = hidden ? `.${PREFIX}` : PREFIX;
  const pattern = hidden ? HIDDEN_NAME : NAME;
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return 0;
  }
  const here = pidNamespace();
  const me = uid();
  let removed = 0;
  let check: MountCheck | undefined;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const path = join(root, name);
    try {
      const st = lstatSync(path);
      if (me !== undefined && st.uid !== me) continue;
      const beside = ['.owner', CLAUDE_TMP_ENV].find((x) => name.endsWith(x));
      const base = beside ? name.slice(0, -beside.length) : name;
      if (!pattern.test(base)) continue;
      if (name !== base) {
        // An owner record, or an env file (#399), whose dir is gone.
        if (st.isFile() && !existsSync(join(root, base))) rmSync(path, { force: true });
        continue;
      }
      if (!st.isDirectory()) continue;
      const owner = readOwner(path, me, home);
      if (!owner?.ns || !here || owner.ns !== here || running(owner.host)) continue;
      if (owner.otherHome) continue;
      check ??= mountCheck();
      if (owner.residue) {
        try {
          // A command still running holds some: the dir and its record stay for the next sweep.
          if (removeSandboxResidue(owner.residue, check).skipped.length > 0) continue;
        } catch {
          // Only ever leaves an empty entry in place.
        }
      }
      // A command still running mounts inside it, or on its env file (#399): kept with its
      // record for the next sweep.
      if (mountedUnder(check, path) || envMounted(check, path)) continue;
      releaseClaudeTmpdir(path);
      if (!existsSync(path)) removed++;
    } catch {
      // Left for the next sweep.
    }
  }
  if (check?.unknown?.()) onUnknown?.();
  return removed;
}

/** The environment a Claude session gets for its private temp dir. */
export function claudeTmpEnv(dir: string): Record<string, string> {
  return { TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir };
}
