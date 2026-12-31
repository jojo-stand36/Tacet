import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENTRY_DENY_MAX,
  exportScript,
  gitDirs,
  HOME_ROOT,
  homeDenies,
  mergeSettings,
  narrowedSandbox,
  SCRUB_WRITE_ROOTS,
  sessionSandbox,
  toolchainReads,
  toolEnv,
} from './narrow.js';
import { CLAUDE_TMP_BUDGET, CLAUDE_TMP_ENV, releaseClaudeTmpdir } from './private-tmp.js';

const linux = process.platform === 'linux';

/** Dirs that `readdirSync` refuses to list, as for a user without read permission (#398). */
const unreadable = vi.hoisted(() => new Set<string>());
/** Paths with this suffix that `writeFileSync` refuses, as on a full disk (#399). */
const unwritable = vi.hoisted(() => ({ suffix: undefined as string | undefined }));
/**
 * Paths with this suffix that something else makes just before `writeFileSync` does: a file, or a
 * symlink to `link` (#399). The real write then refuses it as there.
 */
const planted = vi.hoisted(() => ({
  suffix: undefined as string | undefined,
  link: undefined as string | undefined,
}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const writeFileSync = ((p: Parameters<typeof fs.writeFileSync>[0], ...rest: unknown[]) => {
    if (unwritable.suffix !== undefined && String(p).endsWith(unwritable.suffix)) {
      throw Object.assign(new Error(`ENOSPC: no space left on device, open '${p}'`), {
        code: 'ENOSPC',
      });
    }
    if (planted.suffix !== undefined && String(p).endsWith(planted.suffix)) {
      planted.suffix = undefined;
      if (planted.link !== undefined) fs.symlinkSync(planted.link, String(p));
      else fs.writeFileSync(String(p), 'planted\n');
    }
    // biome-ignore lint/suspicious/noExplicitAny: passes writeFileSync's overloads through as is.
    return (fs.writeFileSync as any)(p, ...rest);
  }) as typeof fs.writeFileSync;
  const readdirSync = ((p: Parameters<typeof fs.readdirSync>[0], ...rest: unknown[]) => {
    if (unreadable.has(String(p))) {
      throw Object.assign(new Error(`EACCES: permission denied, scandir '${p}'`), {
        code: 'EACCES',
      });
    }
    // biome-ignore lint/suspicious/noExplicitAny: passes readdirSync's overloads through as is.
    return (fs.readdirSync as any)(p, ...rest);
  }) as typeof fs.readdirSync;
  return { ...fs, readdirSync, writeFileSync, default: { ...fs, readdirSync, writeFileSync } };
});

let root: string;
let home: string;
let cwd: string;
beforeEach(() => {
  // Short, so a private dir fits Claude's budget in it.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'n-')));
  home = join(root, 'h');
  cwd = join(root, 'wt');
  mkdirSync(home);
  mkdirSync(cwd);
});
afterEach(() => {
  unreadable.clear();
  unwritable.suffix = undefined;
  planted.suffix = undefined;
  planted.link = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** The scrub roots that do not hold the test's temp dir, where its HOME is. */
const away = (): string[] =>
  SCRUB_WRITE_ROOTS.filter((r) => !existsSync(r) || !`${root}/`.startsWith(`${realpathSync(r)}/`));

const dirs = (...ps: string[]): string[] => {
  for (const p of ps) mkdirSync(p, { recursive: true });
  return ps;
};

/** `toolchainReads`' re-opened dirs, sorted. */
const reads = (
  path: string | undefined,
  more: Partial<Parameters<typeof toolchainReads>[0]> = {},
): string[] => toolchainReads({ cwd, home, path, ...more }).allowRead.sort();

describe('toolchainReads', () => {
  it('re-opens a toolchain dir under HOME, and the prefix of its bin or shims', () => {
    const [nvm, pyenv, plain] = dirs(
      join(home, '.nvm', 'versions', 'node', 'v24', 'bin'),
      join(home, '.pyenv', 'shims'),
      join(home, 'scripts'),
    );
    const path = [nvm, pyenv, plain, '/usr/bin', 'relative/bin'].join(':');
    expect(reads(path)).toEqual(
      [
        nvm,
        join(home, '.nvm', 'versions', 'node', 'v24'),
        pyenv,
        join(home, '.pyenv'),
        plain,
      ].sort(),
    );
  });

  it("re-opens ~/.local/lib for ~/.local/bin, never all of ~/.local, nor HOME's own bin's HOME", () => {
    const [local, own] = dirs(join(home, '.local', 'bin'), join(home, 'bin'));
    mkdirSync(join(home, '.local', 'lib'));
    expect(reads(`${local}:${own}`)).toEqual([local, join(home, '.local', 'lib'), own].sort());
  });

  it("re-opens rustup's home with Cargo's bin", () => {
    const [cargo, rustup] = dirs(join(home, '.cargo', 'bin'), join(home, '.rustup'));
    expect(reads(cargo)).toEqual([cargo, join(home, '.cargo'), rustup].sort());
    const [elsewhere, rh] = dirs(join(home, '.c', 'bin'), join(home, 'r'));
    expect(reads(elsewhere, { env: { CARGO_HOME: join(home, '.c'), RUSTUP_HOME: rh } })).toEqual(
      [elsewhere, join(home, '.c'), rh].sort(),
    );
  });

  it('leaves out what is missing, inside the checkout, or not hidden', () => {
    const [inside] = dirs(join(cwd, 'node_modules', '.bin'));
    const missing = join(home, 'gone', 'bin');
    expect(reads([inside, missing, '/usr/bin', '/bin'].join(':'))).toEqual([]);
    expect(toolchainReads({ cwd, home: undefined, path: undefined }).allowRead).toEqual([]);
  });

  it('re-opens no prefix for a bin or shims dir that does not exist', () => {
    const prefix = join(home, '.tool');
    mkdirSync(prefix);
    expect(reads(join(prefix, 'bin'))).toEqual([]);
    expect(reads(join(prefix, 'shims'))).toEqual([]);
  });

  it('re-opens only a dot-folder directly in HOME as a prefix: ~/work/bin, not all of ~/work', () => {
    const [work, deeper, tool] = dirs(
      join(home, 'work', 'bin'),
      join(home, 'work', 'tool', 'bin'),
      join(home, '.tool', 'bin'),
    );
    mkdirSync(join(home, 'work', 'other-repo'));
    expect(reads(work)).toEqual([work]);
    expect(reads(deeper)).toEqual([deeper, join(home, 'work', 'tool')].sort());
    expect(reads(tool)).toEqual([tool, join(home, '.tool')].sort());
  });

  it('gives both spellings of a toolchain reached through a link', () => {
    const [target] = dirs(join(home, 'real', 'tool', 'bin'));
    symlinkSync(join(home, 'real'), join(home, 'link'));
    const via = join(home, 'link', 'tool', 'bin');
    expect(reads(via)).toEqual(
      [via, target, join(home, 'link', 'tool'), join(home, 'real', 'tool')].sort(),
    );
  });

  it('judges a link by its real path: never one to `/`, to HOME or to a hidden root', () => {
    symlinkSync('/', join(home, 'rootlink'));
    symlinkSync(home, join(home, '.homelink'));
    symlinkSync('/home', join(home, '.homes'));
    const [bin] = dirs(join(home, '.homelink', 'bin'));
    const path = [join(home, 'rootlink'), join(home, '.homelink'), join(home, '.homes'), bin];
    // `~/.homelink/bin` is `~/bin`: re-opened in both spellings, but its prefix, HOME, is not.
    expect(reads(path.join(':'))).toEqual([bin, join(home, 'bin')].sort());
  });

  it("never re-opens a direct child of a read-block root, such as another user's /home/<x>", () => {
    const other = readdirSync('/home', { withFileTypes: true }).find((d) => d.isDirectory());
    if (!other) return;
    expect(reads(join('/home', other.name))).toEqual([]);
  });

  it('drops, and reports, a dir that holds a path the session writes', () => {
    // The main checkout's .git, the checkout itself and the sandbox's temp dir, under HOME.
    const main = join(home, 'code', 'main');
    const wt = join(home, '.tacet', 'x', 'wt1');
    const [mainBin, wtBin, cache] = dirs(
      join(main, 'bin'),
      join(home, '.tacet', 'x', 'bin'),
      join(home, '.cache'),
    );
    dirs(join(main, '.git'), wt, join(home, '.cache', 't'));
    const needed = [
      { at: wt, holds: 'the checkout' },
      { at: join(main, '.git'), holds: "the repo's git dir" },
      { at: join(home, '.cache', 't'), holds: "the sandbox's temp dir" },
    ];
    const r = toolchainReads({
      cwd: wt,
      home,
      path: [mainBin, wtBin, cache].join(':'),
      needed,
    });
    // Each bin dir alone: its prefix holds the main .git, or every worktree.
    expect(r.allowRead.sort()).toEqual([mainBin, wtBin].sort());
    expect(r.dropped).toEqual([
      { path: main, holds: "the repo's git dir" },
      { path: join(home, '.tacet', 'x'), holds: 'the checkout' },
      { path: cache, holds: "the sandbox's temp dir" },
    ]);
  });
});

describe('narrowedSandbox', () => {
  it('is Linux only (#390: macOS unverified)', () => {
    expect(
      narrowedSandbox({ cwd, home, claudeTmp: home, path: '', platform: 'darwin' }),
    ).toBeUndefined();
  });

  it.runIf(linux)(
    'turns the read block on and denies writes to each scrub root but the ones it needs',
    () => {
      const n = narrowedSandbox({ cwd, home, claudeTmp: join(home, '.c'), path: '' });
      if (!n) throw new Error('not narrowed');
      expect(n.settings.permissions).toEqual({ blockReadsOutsideWorkingDirectories: true });
      const deny = n.settings.sandbox.filesystem.denyWrite;
      // Nothing denied is the test's dir or above it: HOME and the checkout are in it.
      for (const d of deny) expect(`${root}/`.startsWith(`${d}/`)).toBe(false);
      // The checkout is in the temp dir here: that root is denied entry by entry, and named
      // (HOME first, which is there too), unless it is sticky like `/tmp`, whose entries come and
      // go (left writable, and named), or has too many entries to deny (#398).
      const tmpRoot = SCRUB_WRITE_ROOTS.find((r) => root.startsWith(`${realpathSync(r)}/`));
      expect(n.kept).toEqual([]);
      if (tmpRoot) {
        const at = realpathSync(tmpRoot);
        expect(deny).not.toContain(tmpRoot);
        if (n.sticky?.includes(at) || n.crowded?.some((c) => c.dir === at)) {
          expect(n.entered).toBeUndefined();
        } else expect(n.entered).toEqual([{ root: tmpRoot, holds: 'HOME' }]);
        if (at === '/tmp') expect(n.sticky).toEqual(['/tmp']);
      }
      for (const r of ['/var', '/opt', '/run']) {
        if (r !== tmpRoot && readdirSync('/').includes(r.slice(1))) expect(deny).toContain(r);
      }
      // All of /home is denied, unless the test's dir is under it (#398).
      if (existsSync(HOME_ROOT)) {
        const home = realpathSync(HOME_ROOT);
        if (root.startsWith(`${home}/`)) expect(deny).not.toContain(home);
        else expect(deny).toContain(home);
      }
      // Never a root that does not exist: it would become a mount point on the host. (The
      // entries of a root denied one by one come and go as other tests run.)
      for (const d of deny.filter((p) => dirname(p) === '/')) {
        expect(() => readdirSync(d)).not.toThrow(/ENOENT/);
      }
    },
  );

  it.runIf(linux)(
    'denies /home entry by entry, keeping HOME and the checkout under it (#398)',
    () => {
      // `hm` stands in for /home, with HOME and the checkout in it.
      const hm = join(root, 'hm');
      const me = join(hm, 'me');
      const wt = join(hm, 'shared', 'repo');
      dirs(me, wt, join(hm, 'other'), join(hm, 'shared', 'x'));
      const n = narrowedSandbox({
        cwd: wt,
        home: me,
        claudeTmp: join(me, '.c'),
        path: '',
        roots: [],
        homeRoot: hm,
      });
      expect(n?.settings.sandbox.filesystem.denyWrite).toEqual([
        join(hm, 'other'),
        join(hm, 'shared', 'x'),
      ]);
      expect(n?.kept).toEqual([]);
    },
  );

  it.runIf(linux && existsSync('/var/tmp'))(
    "denies the root that holds the sandbox's temp dir entry by entry (#398)",
    () => {
      const n = narrowedSandbox({ cwd: home, home, claudeTmp: '/var/tmp', path: '' });
      const deny = n?.settings.sandbox.filesystem.denyWrite ?? [];
      expect(n?.kept).not.toContainEqual(expect.objectContaining({ root: '/var' }));
      expect(n?.entered).toContainEqual({ root: '/var', holds: "the sandbox's temp dir" });
      expect(deny).not.toContain('/var');
      expect(deny).not.toContain('/var/tmp');
      // Its other entries are denied, by their real paths (`/var/run` is often a link: left out).
      for (const name of readdirSync('/var')) {
        if (name !== 'tmp' && realpathSync(join('/var', name)) === join('/var', name)) {
          expect(deny).toContain(join('/var', name));
        }
      }
    },
  );

  it.runIf(linux)("denies a root that holds a repo's common git dir entry by entry (#398)", () => {
    // A bare repo with a linked worktree, under a root standing in for /var or /opt.
    const v = join(root, 'v');
    const common = join(v, 'repo.git');
    const gitdir = join(common, 'worktrees', 'wt');
    mkdirSync(gitdir, { recursive: true });
    mkdirSync(join(v, 'other'));
    writeFileSync(join(gitdir, 'commondir'), '../..\n');
    writeFileSync(join(cwd, '.git'), `gitdir: ${gitdir}\n`);
    expect(gitDirs(cwd)).toEqual([gitdir, common]);
    const n = narrowedSandbox({
      cwd,
      home,
      claudeTmp: home,
      path: '',
      roots: [v],
      homeRoot: join(root, 'no-home'),
    });
    expect(n?.kept).toEqual([]);
    expect(n?.entered).toEqual([{ root: v, holds: "the repo's git dir" }]);
    // The common dir is a path the session writes: all of it stays writable.
    expect(n?.settings.sandbox.filesystem.denyWrite).toEqual([join(v, 'other')]);
  });

  it.runIf(linux)('keeps a root that is HOME, or lies in it, whole (#398)', () => {
    // HOME=/root: a deny of any entry in /root would make part of HOME read-only.
    const n = narrowedSandbox({
      cwd,
      home,
      claudeTmp: join(home, '.c'),
      path: '',
      roots: [home],
      homeRoot: join(root, 'no-home'),
    });
    expect(n?.kept).toEqual([{ root: home, holds: 'HOME' }]);
    expect(n?.entered).toBeUndefined();
    expect(n?.settings.sandbox.filesystem.denyWrite).toEqual([]);
    // HOME=/home (or above it): /home is kept whole too, and named.
    const hm = join(root, 'hm');
    dirs(join(hm, 'other'));
    const atHome = narrowedSandbox({
      cwd,
      home: hm,
      claudeTmp: join(hm, '.c'),
      path: '',
      roots: [],
      homeRoot: hm,
    });
    expect(atHome?.kept).toEqual([{ root: hm, holds: 'HOME' }]);
    expect(atHome?.settings.sandbox.filesystem.denyWrite).toEqual([]);
  });

  it.runIf(linux)('leaves a dir with too many entries to deny writable, and says so (#398)', () => {
    const hm = join(root, 'hm');
    const me = join(hm, 'me');
    dirs(me);
    for (let i = 0; i <= ENTRY_DENY_MAX; i++) writeFileSync(join(hm, `f${i}`), '');
    const n = narrowedSandbox({
      cwd: me,
      home: me,
      claudeTmp: join(me, '.c'),
      path: '',
      roots: [],
      homeRoot: hm,
    });
    expect(n?.crowded).toEqual([{ dir: hm, entries: ENTRY_DENY_MAX + 1, left: ENTRY_DENY_MAX }]);
    expect(n?.settings.sandbox.filesystem.denyWrite).toEqual([]);
    // One fewer fits.
    rmSync(join(hm, 'f0'));
    const fits = narrowedSandbox({
      cwd: me,
      home: me,
      claudeTmp: join(me, '.c'),
      path: '',
      roots: [],
      homeRoot: hm,
    });
    expect(fits?.crowded).toBeUndefined();
    expect(fits?.settings.sandbox.filesystem.denyWrite).toHaveLength(ENTRY_DENY_MAX);
  });

  it.runIf(linux)('spends the cap on /home first, then on the other roots (#398)', () => {
    // A root holding the sandbox's temp dir, and /home holding HOME and the checkout, each with
    // 600 entries to deny: /home is denied in full, the other root left writable (crowded).
    const hm = join(root, 'hm');
    const me = join(hm, 'me');
    const other = join(root, 'other');
    const tmp = join(other, 'c');
    dirs(me, tmp);
    for (let i = 0; i < 600; i++) {
      writeFileSync(join(hm, `f${i}`), '');
      writeFileSync(join(other, `f${i}`), '');
    }
    const n = narrowedSandbox({
      cwd: me,
      home: me,
      claudeTmp: tmp,
      path: '',
      roots: [other],
      homeRoot: hm,
    });
    const deny = n?.settings.sandbox.filesystem.denyWrite ?? [];
    expect(deny).toHaveLength(600);
    expect(deny.every((d) => dirname(d) === hm)).toBe(true);
    expect(n?.crowded).toEqual([{ dir: other, entries: 600, left: ENTRY_DENY_MAX - 600 }]);
  });

  it.runIf(linux)(
    'denies a root whole even with no cap left, and calls no dir crowded for it',
    () => {
      // /home takes the whole cap; a root with no path the session writes is still denied whole,
      // and one that holds only the way to the temp dir is not called crowded.
      const hm = join(root, 'hm');
      const me = join(hm, 'me');
      const closed = join(root, 'closed');
      const via = join(root, 'via');
      const tmp = join(via, 'a', 'c');
      dirs(me, closed, tmp);
      for (let i = 0; i < ENTRY_DENY_MAX; i++) writeFileSync(join(hm, `f${i}`), '');
      const n = narrowedSandbox({
        cwd: me,
        home: me,
        claudeTmp: tmp,
        path: '',
        roots: [closed, via],
        homeRoot: hm,
      });
      const deny = n?.settings.sandbox.filesystem.denyWrite ?? [];
      expect(deny).toHaveLength(ENTRY_DENY_MAX + 1);
      expect(deny).toContain(closed);
      expect(n?.crowded).toBeUndefined();
    },
  );

  it.runIf(linux)('names a dir left writable once, though two roots lead to it', () => {
    const r = join(root, 'r');
    const link = join(root, 'rlink');
    const tmp = join(r, 'locked', 'c');
    dirs(join(home, 'x'), tmp);
    symlinkSync(r, link);
    unreadable.add(join(r, 'locked'));
    const n = narrowedSandbox({ cwd, home, claudeTmp: tmp, path: '', roots: [r, link] });
    expect(n?.unlisted).toEqual([join(r, 'locked')]);
  });

  it('finds a separate git dir, and one behind a link; none for a plain .git dir', () => {
    const sep = join(root, 'g');
    mkdirSync(sep);
    writeFileSync(join(cwd, '.git'), 'gitdir: ../g\n');
    expect(gitDirs(cwd)).toEqual([sep]);
    rmSync(join(cwd, '.git'));
    symlinkSync(sep, join(cwd, '.git'));
    expect(gitDirs(cwd)).toEqual([sep]);
    rmSync(join(cwd, '.git'));
    mkdirSync(join(cwd, '.git'));
    expect(gitDirs(cwd)).toEqual([]);
    expect(gitDirs(join(root, 'none'))).toEqual([]);
  });
});

describe.runIf(linux)('homeDenies (#398)', () => {
  let hm: string;
  beforeEach(() => {
    hm = join(root, 'hm');
  });

  it('denies each entry that holds no kept path, enters one that does, and skips links', () => {
    const me = join(hm, 'me');
    const wt = join(hm, 'shared', 'repo');
    dirs(me, wt, join(hm, 'other', 'deep'), join(hm, 'mine'), join(hm, 'shared', 'x'));
    writeFileSync(join(hm, 'f.txt'), 'f\n');
    writeFileSync(join(hm, 'shared', 'y'), 'y\n');
    symlinkSync(join(hm, 'other'), join(hm, 'link'));
    expect(homeDenies({ root: hm, keep: [me, wt, '/elsewhere'] })).toEqual({
      deny: [
        join(hm, 'f.txt'),
        join(hm, 'mine'),
        join(hm, 'other'),
        join(hm, 'shared', 'x'),
        join(hm, 'shared', 'y'),
      ],
      unlisted: [],
      crowded: [],
      sticky: [],
    });
  });

  it('leaves a socket and a fifo alone: they hold no content', async () => {
    const me = join(hm, 'me');
    dirs(me);
    execFileSync('mkfifo', [join(hm, 'fifo')]);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(join(hm, 'sock'), resolve));
    try {
      expect(homeDenies({ root: hm, keep: [me] })).toEqual({
        deny: [],
        unlisted: [],
        crowded: [],
        sticky: [],
      });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('leaves a sticky world-writable dir (/tmp) alone: anyone makes and removes entries there', () => {
    const me = join(hm, 'shared', 'me');
    dirs(me, join(hm, 'shared', 'x'), join(hm, 'other'));
    chmodSync(join(hm, 'shared'), 0o1777);
    expect(homeDenies({ root: hm, keep: [me] })).toEqual({
      deny: [join(hm, 'other')],
      unlisted: [],
      crowded: [],
      sticky: [join(hm, 'shared')],
    });
    // Sticky alone, or world-writable alone, is not enough.
    chmodSync(join(hm, 'shared'), 0o1755);
    expect(homeDenies({ root: hm, keep: [me] }).sticky).toEqual([]);
  });

  it("returns a dir it can't list, denying nothing in it", () => {
    const me = join(hm, 'shared', 'me');
    dirs(me, join(hm, 'shared', 'x'), join(hm, 'other'));
    unreadable.add(join(hm, 'shared'));
    expect(homeDenies({ root: hm, keep: [me] })).toEqual({
      deny: [join(hm, 'other')],
      unlisted: [join(hm, 'shared')],
      crowded: [],
      sticky: [],
    });
  });

  it('leaves a dir writable whose entries would pass the most it may deny', () => {
    const wt = join(hm, 'shared', 'repo');
    dirs(wt, join(hm, 'x'), join(hm, 'shared', 'a'), join(hm, 'shared', 'b'));
    // /home's one entry fits; the two in shared would pass 2: shared stays writable.
    expect(homeDenies({ root: hm, keep: [wt], max: 2 })).toEqual({
      deny: [join(hm, 'x')],
      unlisted: [],
      crowded: [{ dir: join(hm, 'shared'), entries: 2, left: 1 }],
      sticky: [],
    });
    expect(homeDenies({ root: hm, keep: [wt], max: 3 }).crowded).toEqual([]);
  });

  it('never calls a dir crowded that has nothing of its own to deny, whatever is left', () => {
    const wt = join(hm, 'shared', 'repo');
    dirs(wt);
    for (const max of [0, -5]) {
      expect(homeDenies({ root: hm, keep: [wt], max })).toEqual({
        deny: [],
        unlisted: [],
        crowded: [],
        sticky: [],
      });
    }
    dirs(join(hm, 'x'));
    expect(homeDenies({ root: hm, keep: [wt], max: -5 }).crowded).toEqual([
      { dir: hm, entries: 1, left: 0 },
    ]);
  });

  it('denies the root itself when it holds no kept path, and nothing when one holds it', () => {
    dirs(join(hm, 'a'));
    expect(homeDenies({ root: hm, keep: [home] }).deny).toEqual([hm]);
    expect(homeDenies({ root: hm, keep: [hm] }).deny).toEqual([]);
    expect(homeDenies({ root: hm, keep: ['/'] }).deny).toEqual([]);
    expect(homeDenies({ root: join(root, 'none'), keep: [] }).deny).toEqual([]);
  });

  it('judges kept paths and the root by their real paths, denying both spellings', () => {
    const me = join(hm, 'me');
    dirs(me, join(hm, 'b'));
    const alias = join(root, 'alias');
    symlinkSync(hm, alias);
    // HOME spelled through the link to the root, and the root spelled through it.
    expect(homeDenies({ root: alias, keep: [join(alias, 'me')] }).deny).toEqual([
      join(hm, 'b'),
      join(alias, 'b'),
    ]);
    expect(homeDenies({ root: alias, keep: [] }).deny).toEqual([hm, alias]);
  });
});

describe('toolEnv', () => {
  it('points each cache, and XDG_RUNTIME_DIR, into the sandbox temp dir (#399)', () => {
    expect(toolEnv('/h/.tacet-c-abcdef/claude-1000')).toEqual({
      XDG_RUNTIME_DIR: '/h/.tacet-c-abcdef/claude-1000',
      npm_config_cache: '/h/.tacet-c-abcdef/claude-1000/tool-caches/npm',
      pnpm_config_store_dir: '/h/.tacet-c-abcdef/claude-1000/tool-caches/pnpm-store',
      pnpm_config_cache_dir: '/h/.tacet-c-abcdef/claude-1000/tool-caches/pnpm-cache',
      PIP_CACHE_DIR: '/h/.tacet-c-abcdef/claude-1000/tool-caches/pip',
      pnpm_config_virtual_store_type: 'project',
    });
  });

  it('exports each value single-quoted, quotes in it included', () => {
    const script = exportScript({ A: "/h/it's $HOME `x`", b_config: '/b' });
    expect(script.split('\n').slice(1)).toEqual([
      'unset B_CONFIG',
      "export A='/h/it'\\''s $HOME `x`'",
      "export b_config='/b'",
      '',
    ]);
    const out = execFileSync(
      'sh',
      ['-c', `${script}printf '%s|%s|%s' "$A" "$b_config" "$B_CONFIG"`],
      {
        env: { PATH: process.env.PATH, B_CONFIG: '/other' },
      },
    ).toString();
    expect(out).toBe("/h/it's $HOME `x`|/b|");
  });
});

describe('mergeSettings', () => {
  it('merges permissions and sandbox deep, the narrowing winning and lists joined', () => {
    const base = {
      hooks: { Stop: [] },
      permissions: { defaultMode: 'default', blockReadsOutsideWorkingDirectories: false },
      sandbox: { enabled: true, filesystem: { denyWrite: ['/x'], allowWrite: ['/w'] } },
    };
    const over = {
      permissions: { blockReadsOutsideWorkingDirectories: true },
      sandbox: { filesystem: { allowRead: ['/r'], denyWrite: ['/x', '/tmp'] } },
    };
    expect(mergeSettings(base, over)).toEqual({
      hooks: { Stop: [] },
      permissions: { defaultMode: 'default', blockReadsOutsideWorkingDirectories: true },
      sandbox: {
        enabled: true,
        filesystem: { denyWrite: ['/x', '/tmp'], allowWrite: ['/w'], allowRead: ['/r'] },
      },
    });
    expect(mergeSettings(base, undefined)).toEqual(base);
  });
});

describe.runIf(linux)('sessionSandbox', () => {
  it("gives a Bash session TMPDIR in the temp root and the sandbox's temp dir in HOME", () => {
    const s = sessionSandbox({
      bash: true,
      cwd,
      home,
      env: { PATH: '/usr/bin' },
      root,
      roots: away(),
    });
    try {
      expect(s.tmpDir).toMatch(new RegExp(`^${root}/tacet-c-\\w{6}$`));
      expect(s.sandboxTmpDir).toMatch(new RegExp(`^${home}/\\.tacet-c-\\w{6}$`));
      const file = `${s.sandboxTmpDir}${CLAUDE_TMP_ENV}`;
      expect(s.env).toEqual({
        TMPDIR: s.tmpDir,
        CLAUDE_CODE_TMPDIR: s.sandboxTmpDir,
        CLAUDE_ENV_FILE: file,
      });
      expect(s.settings?.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
      // The toolchain caches in the sandbox's temp dir, for the commands alone (#399).
      const sandboxTmp = join(s.sandboxTmpDir ?? '', `claude-${process.getuid?.() ?? 0}`);
      expect(readFileSync(file, 'utf8')).toBe(exportScript(toolEnv(sandboxTmp)));
      expect(statSync(file).mode & 0o777).toBe(0o600);
      // Read-only to the commands that run it.
      expect(s.settings?.sandbox.filesystem.denyWrite).toContain(file);
      // No root here holds the checkout (the temp dir's is left out): no warning.
      expect(s.warnings).toEqual([]);
    } finally {
      for (const d of [s.tmpDir, s.sandboxTmpDir]) if (d) releaseClaudeTmpdir(d);
    }
  });

  it('gives a session without Bash one dir for both, and no settings', () => {
    const s = sessionSandbox({ bash: false, cwd, home, env: {}, root });
    try {
      expect(s.sandboxTmpDir).toBeUndefined();
      expect(s.env).toEqual({ TMPDIR: s.tmpDir, CLAUDE_CODE_TMPDIR: s.tmpDir });
      expect(s.settings).toBeUndefined();
      expect(s.warnings).toEqual([]);
      expect(readdirSync(home)).toEqual([]);
    } finally {
      if (s.tmpDir) releaseClaudeTmpdir(s.tmpDir);
    }
  });

  it('keeps the temp root writable, and says so, when HOME has no room', () => {
    const long = join(root, 'x'.repeat(CLAUDE_TMP_BUDGET));
    mkdirSync(long);
    const s = sessionSandbox({ bash: true, cwd, home: long, env: {}, root, roots: away() });
    try {
      expect(s.sandboxTmpDir).toBeUndefined();
      expect(s.env.CLAUDE_CODE_TMPDIR).toBe(s.tmpDir);
      expect(s.warnings[0]).toMatch(/^HOME .* too long/);
      expect(s.settings).toBeDefined();
      // The caches go in the sandbox's temp dir wherever it is: here in the temp root (#399).
      expect(s.env.CLAUDE_ENV_FILE).toBe(`${s.tmpDir}${CLAUDE_TMP_ENV}`);
      expect(readFileSync(s.env.CLAUDE_ENV_FILE ?? '', 'utf8')).toContain(
        `export XDG_RUNTIME_DIR='${s.tmpDir}/claude-`,
      );
      const none = sessionSandbox({
        bash: true,
        cwd,
        home: undefined,
        env: {},
        root,
        roots: away(),
      });
      if (none.tmpDir) releaseClaudeTmpdir(none.tmpDir);
      expect(none.warnings[0]).toMatch(/no HOME/);
    } finally {
      if (s.tmpDir) releaseClaudeTmpdir(s.tmpDir);
    }
  });

  it("denies HOME's scrub root entry by entry, and makes the dir in HOME (#398)", () => {
    // The test's dir stands in for /var or /tmp, where HOME is, and a dir of its own for the temp
    // root. A deny of HOME's root would make HOME read-only, where bubblewrap makes its mount
    // points: every command would fail.
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'n-t-')));
    mkdirSync(join(root, 'x'));
    const s = sessionSandbox({
      bash: true,
      cwd,
      home,
      env: {},
      root: tmp,
      roots: [root, tmp],
      homeRoot: join(root, 'no-home'),
    });
    try {
      expect(s.sandboxTmpDir).toMatch(new RegExp(`^${home}/\\.tacet-c-\\w{6}$`));
      const file = `${s.sandboxTmpDir}${CLAUDE_TMP_ENV}`;
      expect(s.env).toEqual({
        TMPDIR: s.tmpDir,
        CLAUDE_CODE_TMPDIR: s.sandboxTmpDir,
        CLAUDE_ENV_FILE: file,
      });
      expect(s.warnings).toEqual([
        `this session's sandboxed commands can still make new entries in ${root}, and in the dirs there on the way to HOME, and may rename those dirs: it holds HOME, so only its other entries are denied (#398)`,
      ]);
      // HOME's root, but for HOME and the checkout; the temp root, which holds no path the
      // session's commands write, whole.
      // And the toolchain caches' env file (#399).
      expect(s.settings?.sandbox.filesystem.denyWrite).toEqual([join(root, 'x'), tmp, file]);
    } finally {
      for (const d of [s.tmpDir, s.sandboxTmpDir]) if (d) releaseClaudeTmpdir(d);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('warns of a root kept whole and of dirs left writable in one entered (#398)', () => {
    // The test's dir stands in for /home, and its HOME for the user's; the temp root is a dir of
    // its own. HOME stays the short one every test uses, so that a private dir fits Claude's
    // budget there for any uid (`claude-<uid>` is longer for a non-root user).
    const hm = root;
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'n-t-')));
    dirs(join(hm, 'locked', 'wt'), join(hm, 'crowd', 'wt'), join(hm, 'tmp', 'wt'));
    chmodSync(join(hm, 'tmp'), 0o1777);
    for (let i = 0; i <= ENTRY_DENY_MAX; i++) writeFileSync(join(hm, 'crowd', `f${i}`), '');
    unreadable.add(join(hm, 'locked'));
    const at = (wt: string, h = home) =>
      sessionSandbox({ bash: true, cwd: wt, home: h, env: {}, root: tmp, roots: [], homeRoot: hm });
    const runs = [
      at(join(hm, 'locked', 'wt')),
      at(join(hm, 'crowd', 'wt')),
      at(join(hm, 'tmp', 'wt')),
    ];
    // HOME=/home: /home is kept whole.
    runs.push(at(cwd, hm));
    try {
      expect(runs.map((s) => s.warnings)).toEqual([
        [
          `this session's sandboxed commands can still write in ${join(hm, 'locked')}: it can't be listed, so its entries can't be denied one by one (#398)`,
        ],
        [
          // The other entries of /home but HOME and the one entered: `wt`, `locked` and `tmp`.
          `this session's sandboxed commands can still write anywhere in ${join(hm, 'crowd')}: denying its entries one by one would take ${ENTRY_DENY_MAX + 1} write denies, and only ${ENTRY_DENY_MAX - 3} of the ${ENTRY_DENY_MAX} a session may add (ENTRY_DENY_MAX, within Claude Code's limit on sandbox mounts) were left; with fewer entries there it would be closed (#398)`,
        ],
        [
          `this session's sandboxed commands can still write anywhere in ${join(hm, 'tmp')}: anyone may make and remove entries there, so they are not denied one by one (a command would fail as one goes); to have it closed, move the checkout and the temp dir (and HOME, if it is there) out of ${join(hm, 'tmp')} (#398)`,
        ],
        [
          `this session's sandboxed commands can still write anywhere in ${hm}: it holds HOME, which a write deny would make read-only (#393)`,
        ],
      ]);
      // Each made its private dir in HOME.
      for (const s of runs) expect(s.sandboxTmpDir).toBeDefined();
    } finally {
      for (const s of runs)
        for (const d of [s.tmpDir, s.sandboxTmpDir]) if (d) releaseClaudeTmpdir(d);
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("leaves a caller's CLAUDE_ENV_FILE alone, and says the caches are off (#399)", () => {
    const s = sessionSandbox({
      bash: true,
      cwd,
      home,
      env: { CLAUDE_ENV_FILE: join(home, 'mine.sh') },
      root,
      roots: away(),
    });
    try {
      expect(s.env.CLAUDE_ENV_FILE).toBeUndefined();
      expect(existsSync(`${s.sandboxTmpDir}${CLAUDE_TMP_ENV}`)).toBe(false);
      expect(s.warnings).toEqual([
        "this session's sandboxed commands keep no toolchain caches (npm, pnpm, pip) from one command to the next, and pnpm 12.8.2+ can't install: CLAUDE_ENV_FILE is already set, and Tacet gives them their cache dirs through it (#399)",
      ]);
    } finally {
      for (const d of [s.tmpDir, s.sandboxTmpDir]) if (d) releaseClaudeTmpdir(d);
    }
  });

  it("names a cache variable of the caller's that the commands get another value of (#399)", () => {
    const s = sessionSandbox({
      bash: true,
      cwd,
      home,
      env: {
        npm_config_cache: join(home, '.npm'),
        PNPM_CONFIG_STORE_DIR: '/s',
        PIP_CACHE_DIR: '/x',
        // Tacet's own value: nothing to say.
        pnpm_config_virtual_store_type: 'project',
      },
      root,
      roots: away(),
    });
    try {
      expect(s.warnings).toEqual(
        [
          ['npm_config_cache', 'npm_config_cache'],
          ['pnpm_config_store_dir', 'PNPM_CONFIG_STORE_DIR'],
          ['PIP_CACHE_DIR', 'PIP_CACHE_DIR'],
        ].map(
          ([n, as]) =>
            `this session's sandboxed commands get ${n} set by Tacet, not the ${as} in its environment: their caches are the session's own (#399)`,
        ),
      );
      const script = readFileSync(s.env.CLAUDE_ENV_FILE ?? '', 'utf8');
      expect(script).toMatch(/^export npm_config_cache='.*\/claude-\d+\/tool-caches\/npm'$/m);
      // The other spelling, which pnpm takes over this one, is unset first.
      expect(script).toMatch(/^unset .*\bPNPM_CONFIG_STORE_DIR\b/m);
    } finally {
      for (const d of [s.tmpDir, s.sandboxTmpDir]) if (d) releaseClaudeTmpdir(d);
    }
    // Released with the dir.
    expect(existsSync(s.env.CLAUDE_ENV_FILE ?? '')).toBe(false);
  });

  it("says so, and starts, when the env file can't be written (#399)", () => {
    unwritable.suffix = CLAUDE_TMP_ENV;
    const s = sessionSandbox({ bash: true, cwd, home, env: {}, root, roots: away() });
    try {
      const file = `${s.sandboxTmpDir}${CLAUDE_TMP_ENV}`;
      expect(s.env.CLAUDE_ENV_FILE).toBeUndefined();
      expect(s.settings?.sandbox.filesystem.denyWrite).not.toContain(file);
      expect(existsSync(file)).toBe(false);
      expect(s.warnings).toEqual([
        `this session's sandboxed commands keep no toolchain caches (npm, pnpm, pip) from one command to the next, and pnpm 12.8.2+ can't install: can't write ${file}: ENOSPC: no space left on device, open '${file}' (#399)`,
      ]);
    } finally {
      for (const d of [s.tmpDir, s.sandboxTmpDir]) if (d) releaseClaudeTmpdir(d);
    }
  });

  it.each([
    ['a file', false],
    ['a symlink', true],
  ])("leaves %s already at the env file's path in place, and says so (#399)", (_, link) => {
    // What a symlink there points at: never written through it.
    const target = join(root, 'target');
    writeFileSync(target, 'target\n');
    planted.suffix = CLAUDE_TMP_ENV;
    if (link) planted.link = target;
    const s = sessionSandbox({ bash: true, cwd, home, env: {}, root, roots: away() });
    try {
      const file = `${s.sandboxTmpDir}${CLAUDE_TMP_ENV}`;
      expect(s.env.CLAUDE_ENV_FILE).toBeUndefined();
      expect(s.settings?.sandbox.filesystem.denyWrite).not.toContain(file);
      // Left as it was: not removed, not written through.
      expect(lstatSync(file).isSymbolicLink()).toBe(link);
      expect(readFileSync(file, 'utf8')).toBe(link ? 'target\n' : 'planted\n');
      expect(s.warnings).toEqual([
        `this session's sandboxed commands keep no toolchain caches (npm, pnpm, pip) from one command to the next, and pnpm 12.8.2+ can't install: can't write ${file}: EEXIST: file already exists, open '${file}' (#399)`,
      ]);
    } finally {
      for (const d of [s.tmpDir, s.sandboxTmpDir]) if (d) releaseClaudeTmpdir(d);
    }
    expect(readFileSync(target, 'utf8')).toBe('target\n');
  });

  it('releases both dirs when it fails after making them', () => {
    const env: Record<string, string | undefined> = {};
    Object.defineProperty(env, 'PATH', {
      enumerable: true,
      get: () => {
        throw new Error('boom');
      },
    });
    expect(() => sessionSandbox({ bash: true, cwd, home, env, root, roots: away() })).toThrow(
      'boom',
    );
    expect(readdirSync(root).filter((n) => n.includes('tacet-c-'))).toEqual([]);
    expect(readdirSync(home)).toEqual([]);
  });
});
