import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ANCESTOR_PLACEHOLDERS,
  CHECKOUT_RESIDUE,
  type FdReader,
  gitCommonDir,
  HOME_PLACEHOLDERS,
  liveMountCheck,
  liveMountinfo,
  liveOpenCheck,
  mainCheckout,
  mountPoints,
  namesGoneWorktree,
  type ProcReader,
  placeholderSnapshot,
  removeSandboxConfigLock,
  removeSandboxPlaceholders,
  removeSandboxResidue,
  residueDirs,
  residueFromRecord,
  residueRecord,
  residueSnapshot,
  SANDBOX_ENV,
  SANDBOX_MOUNT_POINTS,
} from './placeholders.js';
import { openCheckBlocker, unreadableProcesses } from './testing/open-check-host.js';

describe('sandbox placeholders (#263)', () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'tacet-placeholders-'));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  /**
   * What Claude Code's Linux sandbox leaves: an empty entry for every protected path missing, and
   * the 0-byte mount points of a session that died mid-command (#391).
   */
  const sandbox = () => {
    for (const p of [...CHECKOUT_RESIDUE].reverse()) {
      // As observed on 2.1.319: these are empty directories, the rest empty files.
      const dir = [
        '.claude',
        '.claude/agents',
        '.claude/commands',
        '.claude/.cc-writes',
        'node_modules',
        'node_modules/.bin',
      ].includes(p);
      try {
        if (dir) mkdirSync(join(cwd, p), { recursive: true });
        else writeFileSync(join(cwd, p), '', { flag: 'wx' });
      } catch {
        // There already.
      }
    }
  };

  it('removes every placeholder the session added, leaving the checkout as it was', () => {
    writeFileSync(join(cwd, 'src.ts'), 'x');
    const before = placeholderSnapshot(cwd);
    sandbox();
    removeSandboxPlaceholders(cwd, before);
    expect(readdirSync(cwd)).toEqual(['src.ts']);
  });

  it('covers the mount points a session that died mid-command leaves (#391)', () => {
    // As seen live on 2.1.319 after a SIGKILL mid-command in a linked worktree.
    expect([...SANDBOX_MOUNT_POINTS].sort()).toEqual(
      [
        '.bash_profile',
        '.bashrc',
        '.gitconfig',
        '.github',
        '.idea',
        '.mcp.json',
        '.profile',
        '.ripgreprc',
        '.vscode',
        '.zprofile',
        '.zshrc',
        'scripts',
      ].sort(),
    );
    for (const p of SANDBOX_MOUNT_POINTS) expect(CHECKOUT_RESIDUE).toContain(p);
    // Children before their parents, so a parent emptied by the removal goes too.
    for (const list of [CHECKOUT_RESIDUE, ANCESTOR_PLACEHOLDERS, HOME_PLACEHOLDERS]) {
      list.forEach((p, i) => {
        expect(
          list.slice(i + 1).some((q) => q.startsWith(`${p}/`)),
          p,
        ).toBe(false);
      });
    }
  });

  it('keeps a mount-point name the checkout had, or that has content (#391)', () => {
    mkdirSync(join(cwd, 'scripts'));
    writeFileSync(join(cwd, '.mcp.json'), '');
    const before = placeholderSnapshot(cwd);
    sandbox();
    writeFileSync(join(cwd, '.vscode'), '{}');
    removeSandboxPlaceholders(cwd, before);
    expect(readdirSync(cwd).sort()).toEqual(['.mcp.json', '.vscode', 'scripts']);
  });

  it('keeps what existed before, has content, or is a link, and new entries inside it', () => {
    writeFileSync(join(cwd, '.env'), '');
    mkdirSync(join(cwd, '.claude'));
    writeFileSync(join(cwd, '.claude', 'mine.md'), 'mine');
    mkdirSync(join(cwd, 'node_modules', 'x'), { recursive: true });
    const before = placeholderSnapshot(cwd);
    sandbox();
    // The Worker wrote these during the session.
    writeFileSync(join(cwd, 'package.json'), '{"name":"x"}');
    rmSync(join(cwd, 'yarn.lock'));
    symlinkSync('src.ts', join(cwd, 'yarn.lock'));
    mkdirSync(join(cwd, '.claude', 'agents', 'a'), { recursive: true });
    removeSandboxPlaceholders(cwd, before);
    expect(readdirSync(cwd).sort()).toEqual(
      ['.claude', '.env', 'node_modules', 'package.json', 'yarn.lock'].sort(),
    );
    // Inside a directory that existed: the sandbox's empty additions go, the Worker's stay.
    expect(readdirSync(join(cwd, '.claude')).sort()).toEqual(['agents', 'mine.md']);
    expect(readdirSync(join(cwd, 'node_modules'))).toEqual(['x']);
  });

  it('never follows a symlinked parent out of the checkout', () => {
    const outside = mkdtempSync(join(tmpdir(), 'tacet-placeholders-out-'));
    try {
      mkdirSync(join(outside, 'agents'));
      const before = placeholderSnapshot(cwd);
      // The session made `.claude` a link to a directory elsewhere, holding an empty `agents/`.
      symlinkSync(outside, join(cwd, '.claude'));
      expect(removeSandboxPlaceholders(cwd, before)).toEqual([]);
      expect(readdirSync(outside)).toEqual(['agents']);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe("sandbox residue in the user's HOME (#263)", () => {
  let root: string;
  let cwd: string;
  let home: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'tacet-residue-'));
    cwd = join(root, 'checkout');
    home = join(root, 'home');
    mkdirSync(cwd);
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const DIRS = new Set([
    '.npm',
    '.local',
    '.claude/bridge-spawn',
    '.claude/ssh',
    '.claude',
    '.config/anthropic',
    '.config/gh',
    '.config/git',
    '.config/glab-cli',
    '.config/pip',
    '.config',
    '.pip',
  ]);
  /** What the sandbox leaves in HOME, as observed on 2.1.319: an empty entry for each missing. */
  const sandbox = () => {
    for (const p of [...HOME_PLACEHOLDERS].reverse()) {
      try {
        if (DIRS.has(p)) mkdirSync(join(home, p), { recursive: true });
        else writeFileSync(join(home, p), '', { flag: 'wx' });
      } catch {
        // There already.
      }
    }
  };

  it('leaves HOME as it was, and never touches what was there or has content', () => {
    // The user's own: a dotfile (even an empty one), a config dir with a file in it.
    writeFileSync(join(home, '.bashrc'), 'alias x=y\n');
    writeFileSync(join(home, '.netrc'), '');
    mkdirSync(join(home, '.config', 'gh'), { recursive: true });
    writeFileSync(join(home, '.config', 'gh', 'hosts.yml'), 'x');
    const r = residueSnapshot(cwd, home, 'linux');
    sandbox();
    // Written during the session: kept, being someone's.
    writeFileSync(join(home, '.gitconfig'), '[user]\n');
    mkdirSync(join(home, '.npm', '_cacache'), { recursive: true });
    const { removed } = removeSandboxResidue(r);
    expect(removed).toContain(join('~', '.zshrc'));
    // The mount points of a session that died mid-command (#391).
    for (const p of ['.ssh', '.zshenv', '.mcp.json', '.local', '.claude/bridge-spawn']) {
      expect(removed).toContain(join('~', p));
    }
    expect(removed).not.toContain(join('~', '.netrc'));
    expect(readdirSync(home).sort()).toEqual(
      ['.bashrc', '.config', '.gitconfig', '.netrc', '.npm'].sort(),
    );
    expect(readdirSync(join(home, '.config'))).toEqual(['gh']);
  });

  it('removes nothing behind a symlinked parent in HOME', () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(join(elsewhere, 'git'), { recursive: true });
    const r = residueSnapshot(cwd, home, 'linux');
    symlinkSync(elsewhere, join(home, '.config'));
    removeSandboxResidue(r);
    expect(readdirSync(join(elsewhere))).toEqual(['git']);
  });

  it('leaves HOME alone outside Linux, or for a session without a HOME', () => {
    for (const r of [
      residueSnapshot(cwd, home, 'darwin'),
      residueSnapshot(cwd, undefined, 'linux'),
    ]) {
      sandbox();
      expect(removeSandboxResidue(r).removed).toEqual([]);
      expect(readdirSync(home)).toContain('.bashrc');
    }
  });

  it('turns the npm log off for the sessions it runs', () => {
    expect(SANDBOX_ENV).toEqual({ npm_config_logs_max: '0' });
  });
});

/** A throwaway git repo with a linked worktree, as Tacet's checkouts are. */
function gitRepo(root: string): { repo: string; wt: string } {
  const repo = join(root, 'repo');
  const wt = join(root, 'wts', 'wt');
  mkdirSync(repo);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, env, stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  git(
    '-c',
    'user.name=t',
    '-c',
    'user.email=t@t.invalid',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'x',
  );
  git('worktree', 'add', '-q', wt);
  return { repo, wt };
}

describe('sandbox mount points above the checkout (#391)', () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-ancestors-')));
    home = join(root, 'home');
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** What a session that died mid-command leaves in `dir`: a `.claude` dir or its entries. */
  const leave = (dir: string) => {
    try {
      mkdirSync(join(dir, '.claude'));
    } catch {
      // There already: the sandbox fills in its missing entries instead.
      for (const p of ANCESTOR_PLACEHOLDERS.filter((p) => p.startsWith('.claude/'))) {
        try {
          writeFileSync(join(dir, p), '', { flag: 'wx' });
        } catch {
          // There already.
        }
      }
    }
    try {
      writeFileSync(join(dir, '.mcp.json'), '', { flag: 'wx' });
    } catch {
      // There already.
    }
  };

  it('looks in every ancestor below HOME or `/`, and the main checkout of a linked worktree', () => {
    const { repo, wt } = gitRepo(root);
    expect(mainCheckout(wt)).toBe(repo);
    expect(mainCheckout(repo)).toBeUndefined();
    expect(mainCheckout(home)).toBeUndefined();
    const dirs = residueDirs(wt, home);
    expect(dirs.slice(0, 2)).toEqual([join(root, 'wts'), root]);
    expect(dirs).toContain(repo);
    expect(dirs).not.toContain('/');
    expect(dirs).not.toContain(home);
    // Under HOME: up to HOME, which has its own list.
    const below = join(home, 'a', 'b');
    mkdirSync(below, { recursive: true });
    expect(residueDirs(below, home)).toEqual([join(home, 'a')]);
    // From the real path: a cwd reached through a link is walked where it really is.
    symlinkSync(below, join(root, 'link'));
    expect(residueDirs(join(root, 'link'), home)).toEqual([join(home, 'a')]);
  });

  it('removes what the session left above a linked worktree, and keeps what was there', () => {
    const { repo, wt } = gitRepo(root);
    // The main checkout and one ancestor have a `.claude` of their own.
    mkdirSync(join(repo, '.claude'));
    writeFileSync(join(repo, '.claude', 'x.md'), 'x');
    mkdirSync(join(root, 'wts', '.claude'));
    writeFileSync(join(root, '.mcp.json'), '');
    const r = residueSnapshot(wt, home, 'linux');
    for (const d of [join(root, 'wts'), root, repo]) leave(d);
    // Written during the session: kept, being someone's.
    writeFileSync(join(root, 'wts', '.mcp.json'), '{}');
    const { removed } = removeSandboxResidue(r);
    expect(removed).toContain(join(repo, '.mcp.json'));
    expect(removed).toContain(join(root, 'wts', '.claude', 'settings.json'));
    expect(readdirSync(join(repo, '.claude'))).toEqual(['x.md']);
    expect(readdirSync(join(root, 'wts', '.claude'))).toEqual([]);
    expect(existsSync(join(root, 'wts', '.mcp.json'))).toBe(true);
    // Existed before, empty or not: kept.
    expect(existsSync(join(root, '.mcp.json'))).toBe(true);
    expect(existsSync(join(root, '.claude'))).toBe(false);
  });

  it('touches no ancestor that became a symlink, nor anything above `/`', () => {
    const cwd = join(root, 'p', 'cwd');
    mkdirSync(cwd, { recursive: true });
    const r = residueSnapshot(cwd, home, 'linux');
    // The ancestor `p` is moved away and replaced by a link to it: what is there is not touched.
    renameSync(join(root, 'p'), join(root, 'elsewhere'));
    symlinkSync(join(root, 'elsewhere'), join(root, 'p'));
    leave(join(root, 'elsewhere'));
    removeSandboxResidue(r);
    expect(readdirSync(join(root, 'elsewhere')).sort()).toEqual(['.claude', '.mcp.json', 'cwd']);
    expect(r.ancestors?.map((a) => a.dir)).not.toContain('/');
  });

  it('records nothing above the checkout off Linux', () => {
    const r = residueSnapshot(home, undefined, 'darwin');
    expect(r.ancestors).toBeUndefined();
    expect(r.gitMissing).toBeUndefined();
    expect(r.home).toBeUndefined();
  });
});

describe('the empty `.git` of a plain cwd (#358, #391)', () => {
  let root: string;
  let cwd: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-plain-git-')));
    cwd = join(root, 'cwd');
    mkdirSync(cwd);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('removes an empty `.git` left in a cwd that had none', () => {
    const r = residueSnapshot(cwd, undefined, 'linux');
    expect(r.gitMissing).toBe(true);
    mkdirSync(join(cwd, '.git'));
    expect(removeSandboxResidue(r).removed).toContain('.git');
    expect(existsSync(join(cwd, '.git'))).toBe(false);
  });

  it('never removes a `.git` that was there, is a repo, a file or a link', () => {
    // There before the session: kept, even empty.
    mkdirSync(join(cwd, '.git'));
    const had = residueSnapshot(cwd, undefined, 'linux');
    expect(had.gitMissing).toBeUndefined();
    removeSandboxResidue(had);
    expect(existsSync(join(cwd, '.git'))).toBe(true);
    rmSync(join(cwd, '.git'), { recursive: true });
    // Made during the session: a repo (`git init`, a `HEAD`) is never empty, so `rmdir` refuses it.
    const r = residueSnapshot(cwd, undefined, 'linux');
    mkdirSync(join(cwd, '.git'));
    writeFileSync(join(cwd, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    removeSandboxResidue(r);
    expect(existsSync(join(cwd, '.git', 'HEAD'))).toBe(true);
    rmSync(join(cwd, '.git'), { recursive: true });
    // A linked worktree's `.git` file, or a link to an empty directory elsewhere: kept.
    writeFileSync(join(cwd, '.git'), 'gitdir: /elsewhere/.git/worktrees/x\n');
    removeSandboxResidue(r);
    expect(existsSync(join(cwd, '.git'))).toBe(true);
    rmSync(join(cwd, '.git'));
    mkdirSync(join(root, 'empty'));
    symlinkSync(join(root, 'empty'), join(cwd, '.git'));
    expect(removeSandboxResidue(r).removed).toEqual([]);
    expect(existsSync(join(root, 'empty'))).toBe(true);
  });
});

describe('mount points a running sandboxed command holds (#391)', () => {
  let root: string;
  let cwd: string;
  let home: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-mounted-')));
    cwd = join(root, 'p', 'cwd');
    home = join(root, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  /** A mountinfo line for a bubblewrap deny bind at `at` (escaped as the kernel does). */
  const line = (id: number, at: string) =>
    `${id} 1 0:5 /null ${at.replace(/ /g, '\\040')} ro,nosuid shared:2 - devtmpfs udev rw`;

  it('reads mount points from mountinfo, undoing the octal escapes', () => {
    const text = [
      '22 29 0:21 / /proc rw,relatime - proc proc rw',
      line(23, '/w/a dir/.mcp.json'),
      '24 29 0:6 / /x\\134y\\011z rw - tmpfs tmpfs rw',
      '',
    ].join('\n');
    expect(mountPoints(text)).toEqual(['/proc', '/w/a dir/.mcp.json', '/x\\y\tz']);
  });

  it('asks the mount tables once, only when there is something to remove, and only on Linux', () => {
    let reads = 0;
    const read = () => {
      reads++;
      return [line(30, '/w/.mcp.json')];
    };
    const check = liveMountCheck(read, 'linux');
    expect(reads).toBe(0);
    expect(check('/w/.mcp.json')).toBe(true);
    expect(check('/w/.bashrc')).toBe(false);
    expect(reads).toBe(1);
    expect(liveMountCheck(read, 'darwin')('/w/.mcp.json')).toBe(false);
    expect(reads).toBe(1);
    // Mount tables that can't be read at all: everything counts as held, nothing is removed.
    const broken = liveMountCheck(() => {
      throw new Error('no /proc');
    }, 'linux');
    expect(broken('/w/anything')).toBe(true);
    // Nor when the reader says it can't tell, or read no table.
    expect(liveMountCheck(() => undefined, 'linux')('/w/anything')).toBe(true);
    expect(liveMountCheck(() => [], 'linux')('/w/anything')).toBe(true);
    // One table with nothing held: nothing is.
    expect(liveMountCheck(() => [''], 'linux')('/w/anything')).toBe(false);
  });

  it('tells whether a mount point lies inside a directory, and whether it could not tell', () => {
    const check = liveMountCheck(() => [line(30, '/t/tacet-c-a/claude-0/.claude')], 'linux');
    expect(check.unknown?.()).toBe(false);
    expect(check.under?.('/t/tacet-c-a')).toBe(true);
    expect(check.under?.('/t/tacet-c-a/')).toBe(true);
    // Not the path itself, nor a sibling that shares its start.
    expect(check.under?.('/t/tacet-c-a/claude-0/.claude')).toBe(false);
    expect(check.under?.('/t/tacet-c')).toBe(false);
    expect(check.unknown?.()).toBe(false);
    const unknown = liveMountCheck(() => undefined, 'linux');
    expect(unknown.under?.('/anywhere')).toBe(true);
    expect(unknown.unknown?.()).toBe(true);
    const off = liveMountCheck(() => undefined, 'darwin');
    expect([off('/x'), off.under?.('/x'), off.unknown?.()]).toEqual([false, false, false]);
  });

  it('removes only the entries it is told to, and the listed directories that hold one', () => {
    const r = residueSnapshot(cwd, home, 'linux');
    const none = liveMountCheck(() => [''], 'linux');
    writeFileSync(join(cwd, '.github'), '');
    writeFileSync(join(cwd, '.bashrc'), '');
    mkdirSync(join(home, '.local', 'bin'), { recursive: true });
    writeFileSync(join(home, '.ssh'), '');
    writeFileSync(join(root, 'p', '.mcp.json'), '');
    const only = new Set(['.github', join('~', '.local', 'bin')]);
    const { removed, skipped } = removeSandboxResidue(r, none, only);
    expect(skipped).toEqual([]);
    expect(removed.sort()).toEqual(
      ['.github', join('~', '.local', 'bin'), join('~', '.local')].sort(),
    );
    for (const p of [join(cwd, '.bashrc'), join(home, '.ssh'), join(root, 'p', '.mcp.json')]) {
      expect(existsSync(p), p).toBe(true);
    }
    // Nothing to remove: nothing is read.
    let reads = 0;
    const counting = liveMountCheck(() => {
      reads++;
      return [''];
    }, 'linux');
    expect(removeSandboxResidue(r, counting, new Set())).toEqual({ removed: [], skipped: [] });
    expect(reads).toBe(0);
  });

  it('reads the live mount tables of this machine', () => {
    if (process.platform !== 'linux') return;
    const texts = liveMountinfo() ?? [];
    expect(texts.length).toBeGreaterThan(0);
    expect(texts.flatMap(mountPoints)).toContain('/');
  });

  describe('every live process, read through its threads where it must be', () => {
    type Entry = string | string[] | Error | (() => string);
    const fail = (code: string) => Object.assign(new Error(code), { code });
    const ME = process.getuid?.() ?? 1000;
    /**
     * A `/p` that holds `entries` (a list for a directory), and every `mountinfo` read. A path's
     * owner is the entry `<path>@uid` (a uid, or an error to throw), this user by default.
     */
    const fakeProc = (entries: Record<string, Entry>): ProcReader & { reads: string[] } => {
      const reads: string[] = [];
      const get = (p: string) => {
        const e = entries[p];
        if (e === undefined) throw fail('ENOENT');
        if (e instanceof Error) throw e;
        return typeof e === 'function' ? e() : e;
      };
      return {
        reads,
        list: (p) => {
          const v = get(p);
          if (!Array.isArray(v)) throw fail('ENOTDIR');
          return v;
        },
        read: (p) => {
          if (p.endsWith('/mountinfo')) reads.push(p);
          const v = get(p);
          if (typeof v !== 'string') throw fail('EISDIR');
          return v;
        },
        link: (p) => {
          const v = get(p);
          if (typeof v !== 'string') throw fail('EINVAL');
          return v;
        },
        owner: (p) => {
          const e = entries[`${p}@uid`];
          if (e instanceof Error) throw e;
          return e === undefined ? ME : Number(e);
        },
      };
    };
    const OWN = 'mnt:[1]';
    /** A process in namespace `ns` whose own entry reads. */
    const proc = (pid: number, ns: string, text: string): Record<string, Entry> => ({
      [`/p/${pid}/ns/mnt`]: ns,
      [`/p/${pid}/mountinfo`]: text,
    });
    /** A thread whose table can't be read (`code`), in state `state`. */
    const unreadable = (at: string, state: string, code = 'EINVAL'): Record<string, Entry> => ({
      [`${at}/ns/mnt`]: fail(code),
      [`${at}/mountinfo`]: fail(code),
      [`${at}/stat`]: `9 (a) b) ${state} 1 1`,
    });
    const me = (pids: string[]) => ({ '/p': ['self', ...pids], '/p/self/ns/mnt': OWN });

    it('reads a process whose main thread exited through a thread still running', () => {
      const fs = fakeProc({
        ...me(['10', '20']),
        ...proc(10, OWN, line(1, '/')),
        // The leader has exited (a zombie thread); thread 21 runs the sandboxed command.
        ...unreadable('/p/20', 'Z'),
        '/p/20/task': ['20', '21'],
        ...unreadable('/p/20/task/20', 'Z'),
        '/p/20/task/21/ns/mnt': 'mnt:[2]',
        '/p/20/task/21/mountinfo': line(2, '/w/.vscode'),
      });
      const texts = liveMountinfo('/p', fs);
      expect(texts?.flatMap(mountPoints)).toEqual(['/', '/w/.vscode']);
    });

    it('cannot tell when a live process reads through none of its threads', () => {
      for (const code of ['EINVAL', 'EACCES']) {
        const fs = fakeProc({
          ...me(['10', '20']),
          ...proc(10, OWN, line(1, '/')),
          ...unreadable('/p/20', 'S', code),
          '/p/20/task': ['20', '21'],
          ...unreadable('/p/20/task/20', 'Z', code),
          ...unreadable('/p/20/task/21', 'S', code),
        });
        expect(liveMountinfo('/p', fs), code).toBeUndefined();
      }
      // Nor when its threads can't even be listed.
      const unlisted = fakeProc({
        ...me(['10', '20']),
        ...proc(10, OWN, line(1, '/')),
        ...unreadable('/p/20', 'S'),
        '/p/20/task': fail('EACCES'),
      });
      expect(liveMountinfo('/p', unlisted)).toBeUndefined();
    });

    it('leaves out an exiting process whose threads have dropped their mount namespace (#403)', () => {
      // `do_exit` drops a thread's namespaces before it becomes a zombie: still `R`, its
      // `mountinfo` answers `EINVAL` and its `ns/mnt` link `ENOENT`.
      const exiting = (at: string): Record<string, Entry> => ({
        ...unreadable(at, 'R'),
        [`${at}/ns/mnt`]: fail('ENOENT'),
      });
      const fs = fakeProc({
        ...me(['10', '20', '30']),
        ...proc(10, OWN, line(1, '/')),
        ...exiting('/p/20'),
        '/p/20/task': ['20'],
        ...exiting('/p/20/task/20'),
        // A leader already a zombie, its last thread on the way out.
        ...unreadable('/p/30', 'Z'),
        '/p/30/task': ['30', '31'],
        ...unreadable('/p/30/task/30', 'Z'),
        ...exiting('/p/30/task/31'),
      });
      expect(liveMountinfo('/p', fs)?.flatMap(mountPoints)).toEqual(['/']);
      // A thread still running beside an exiting one is read.
      const beside = fakeProc({
        ...me(['10', '40']),
        ...proc(10, OWN, line(1, '/')),
        ...exiting('/p/40'),
        '/p/40/task': ['40', '41'],
        ...exiting('/p/40/task/40'),
        '/p/40/task/41/ns/mnt': 'mnt:[2]',
        '/p/40/task/41/mountinfo': line(2, '/w/.vscode'),
      });
      expect(liveMountinfo('/p', beside)?.flatMap(mountPoints)).toEqual(['/', '/w/.vscode']);
      // A thread that can't be read for another reason still counts, its namespace readable or
      // not (`EACCES`: an LSM's denial; a thread reaped meanwhile answers `ENOENT` at lookup, or
      // `EACCES` while its dentry is held, and holds nothing either way): unknown.
      for (const [code, link] of [
        ['EACCES', 'mnt:[2]'],
        ['EACCES', fail('EACCES')],
        ['EINVAL', fail('EACCES')],
      ] as const) {
        const held = fakeProc({
          ...me(['10', '20']),
          ...proc(10, OWN, line(1, '/')),
          ...unreadable('/p/20', 'R', code),
          '/p/20/task': ['20', '21'],
          ...exiting('/p/20/task/20'),
          ...unreadable('/p/20/task/21', 'S', code),
          '/p/20/task/21/ns/mnt': link,
        });
        expect(liveMountinfo('/p', held), code).toBeUndefined();
      }
    });

    it("reads a process's own entry again when one of its threads exec'd meanwhile (#403)", () => {
      // A non-leader thread (21) execs: `de_thread` waits for the leader (20) to exit, then gives
      // 21 the leader's tid. The scan sees the leader exiting, then tid 21 gone; after the swap
      // `/p/20` names the thread that exec'd, which reads (`ns`, `mountinfo`) or not.
      const execd = (ns: Entry, mountinfo: Entry) => {
        let swapped = false;
        /** `before` until tid 21 was found gone, `after` from then on. */
        const swap = (before: Error, after: Entry) => () => {
          const e = swapped ? after : before;
          if (e instanceof Error) throw e;
          return typeof e === 'function' ? e() : (e as string);
        };
        return fakeProc({
          ...me(['10', '20']),
          ...proc(10, OWN, line(1, '/')),
          '/p/20/ns/mnt': swap(fail('ENOENT'), ns),
          '/p/20/mountinfo': swap(fail('EINVAL'), mountinfo),
          '/p/20/stat': '9 (a) b) R 1 1',
          '/p/20/task': ['20', '21'],
          ...unreadable('/p/20/task/20', 'R'),
          '/p/20/task/20/ns/mnt': fail('ENOENT'),
          '/p/20/task/21/mountinfo': () => {
            swapped = true;
            throw fail('ENOENT');
          },
        });
      };
      const fs = execd('mnt:[2]', line(2, '/w/.vscode'));
      expect(liveMountinfo('/p', fs)?.flatMap(mountPoints)).toEqual(['/', '/w/.vscode']);
      expect(fs.reads).toEqual([
        '/p/10/mountinfo',
        '/p/20/mountinfo',
        '/p/20/task/20/mountinfo',
        '/p/20/task/21/mountinfo',
        '/p/20/mountinfo',
      ]);
      // Its own entry can't be read the second time either, its namespace still held: unknown.
      expect(liveMountinfo('/p', execd('mnt:[2]', fail('EACCES')))).toBeUndefined();
      // Gone by then, or exiting with its namespace dropped: left out, as before.
      expect(liveMountinfo('/p', execd(fail('ENOENT'), fail('ENOENT')))).toEqual([line(1, '/')]);
      expect(liveMountinfo('/p', execd(fail('ENOENT'), fail('EINVAL')))).toEqual([line(1, '/')]);
    });

    it('reads through its threads a process whose own entry says it is gone', () => {
      // The kernel answers ENOENT for a while as a leader thread exits with others still running.
      const fs = fakeProc({
        ...me(['10', '20']),
        ...proc(10, OWN, line(1, '/')),
        '/p/20/ns/mnt': fail('ENOENT'),
        '/p/20/mountinfo': fail('ENOENT'),
        '/p/20/task': ['20', '21'],
        '/p/20/task/20/mountinfo': fail('ENOENT'),
        '/p/20/task/21/ns/mnt': 'mnt:[2]',
        '/p/20/task/21/mountinfo': line(2, '/w/.vscode'),
      });
      expect(liveMountinfo('/p', fs)?.flatMap(mountPoints)).toEqual(['/', '/w/.vscode']);
      // Its threads can't be listed for a reason other than its being gone: unknown.
      const unlisted = fakeProc({
        ...me(['10', '20']),
        ...proc(10, OWN, line(1, '/')),
        '/p/20/mountinfo': fail('ENOENT'),
        '/p/20/task': fail('EACCES'),
      });
      expect(liveMountinfo('/p', unlisted)).toBeUndefined();
    });

    it("ignores another user's process it can't read, never one of this user's", () => {
      const other = String(ME + 1);
      /** Process 20, unreadable through every thread (or its threads unlisted), owned by `uid`. */
      const hidden = (uid: Entry, listed = true): Record<string, Entry> => ({
        ...me(['10', '20']),
        ...proc(10, OWN, line(1, '/')),
        ...unreadable('/p/20', 'S', 'EACCES'),
        '/p/20@uid': uid,
        ...(listed
          ? { '/p/20/task': ['20'], ...unreadable('/p/20/task/20', 'S', 'EACCES') }
          : { '/p/20/task': fail('EACCES') }),
      });
      // hidepid=1: another user's process shows in the listing but can't be read.
      for (const listed of [true, false]) {
        expect(liveMountinfo('/p', fakeProc(hidden(other, listed)), ME)).toEqual([line(1, '/')]);
        expect(liveMountinfo('/p', fakeProc(hidden(String(ME), listed)), ME)).toBeUndefined();
      }
      // Gone by the time its owner is asked: left out. An owner that can't be told: unknown.
      expect(liveMountinfo('/p', fakeProc(hidden(fail('ENOENT'))), ME)).toEqual([line(1, '/')]);
      expect(liveMountinfo('/p', fakeProc(hidden(fail('EACCES'))), ME)).toBeUndefined();
      // So is every process that can't be read, when this process's uid can't be told.
      expect(liveMountinfo('/p', fakeProc(hidden(other)), null)).toBeUndefined();
    });

    it('leaves out a process that vanished, or whose every thread is a zombie', () => {
      const fs = fakeProc({
        ...me(['10', '20', '30', '40']),
        ...proc(10, OWN, line(1, '/')),
        // Gone between the listing and the read.
        '/p/20/mountinfo': fail('ENOENT'),
        // Gone between the read and the thread listing.
        ...unreadable('/p/30', 'S'),
        // A zombie not yet reaped: it holds no mount namespace.
        ...unreadable('/p/40', 'Z'),
        '/p/40/task': ['40'],
        ...unreadable('/p/40/task/40', 'Z'),
      });
      expect(liveMountinfo('/p', fs)?.flatMap(mountPoints)).toEqual(['/']);
    });

    it("cannot tell when nothing was read, or this process's own namespace was not", () => {
      expect(liveMountinfo('/p', fakeProc(me([])))).toBeUndefined();
      const others = fakeProc({ ...me(['20']), ...proc(20, 'mnt:[2]', line(2, '/')) });
      expect(liveMountinfo('/p', others)).toBeUndefined();
      // Its own namespace unknown too.
      const noSelf = fakeProc({ '/p': ['10'], ...proc(10, OWN, line(1, '/')) });
      expect(liveMountinfo('/p', noSelf)).toBeUndefined();
    });

    it('reads each namespace once, and never takes a reused pid for one it did not read', () => {
      const fs = fakeProc({
        ...me(['10', '11', '20', '21']),
        ...proc(10, OWN, line(1, '/')),
        ...proc(11, OWN, line(1, '/')),
        // Pid 20 was reused while it was read: what it read was not namespace 2.
        '/p/20/ns/mnt': (() => {
          let n = 0;
          return () => (n++ === 0 ? 'mnt:[2]' : 'mnt:[3]');
        })(),
        '/p/20/mountinfo': line(3, '/x'),
        ...proc(21, 'mnt:[2]', line(2, '/w/.vscode')),
      });
      const texts = liveMountinfo('/p', fs);
      expect(fs.reads).toEqual(['/p/10/mountinfo', '/p/20/mountinfo', '/p/21/mountinfo']);
      expect(texts?.flatMap(mountPoints)).toEqual(['/', '/x', '/w/.vscode']);
    });
  });

  it('keeps an empty entry that is a live mount point, and reports it as skipped', () => {
    const r = residueSnapshot(cwd, home, 'linux');
    // The command still runs: bubblewrap holds these as mount points in its namespace.
    writeFileSync(join(cwd, '.vscode'), '');
    writeFileSync(join(cwd, '.bashrc'), '');
    mkdirSync(join(cwd, '.git'));
    mkdirSync(join(root, 'p', '.claude'));
    writeFileSync(join(root, 'p', '.mcp.json'), '');
    writeFileSync(join(home, '.zshenv'), '');
    writeFileSync(join(home, '.ssh'), '');
    const held = [
      join(cwd, '.vscode'),
      join(cwd, '.git'),
      join(root, 'p', '.claude'),
      join(home, '.zshenv'),
    ];
    const mounted = liveMountCheck(() => [held.map((p, i) => line(40 + i, p)).join('\n')], 'linux');
    const { removed, skipped } = removeSandboxResidue(r, mounted);
    expect(skipped.sort()).toEqual(
      ['.vscode', '.git', join(root, 'p', '.claude'), join('~', '.zshenv')].sort(),
    );
    for (const p of held) expect(existsSync(p), p).toBe(true);
    expect(removed.sort()).toEqual(
      ['.bashrc', join(root, 'p', '.mcp.json'), join('~', '.ssh')].sort(),
    );
    // Once the command is gone, a later cleanup removes them.
    const after = removeSandboxResidue(
      r,
      liveMountCheck(() => [''], 'linux'),
    );
    expect(after.skipped).toEqual([]);
    for (const p of held) expect(existsSync(p), p).toBe(false);
  });

  it('touches nothing in a checkout or HOME that became a symlink', () => {
    const r = residueSnapshot(cwd, home, 'linux');
    const none = liveMountCheck(() => [''], 'linux');
    for (const [dir, name] of [
      [cwd, '.vscode'],
      [home, '.zshenv'],
    ] as const) {
      renameSync(dir, `${dir}-real`);
      symlinkSync(`${dir}-real`, dir);
      writeFileSync(join(`${dir}-real`, name), '');
    }
    expect(removeSandboxResidue(r, none).removed).toEqual([]);
    expect(existsSync(join(`${cwd}-real`, '.vscode'))).toBe(true);
    expect(existsSync(join(`${home}-real`, '.zshenv'))).toBe(true);
  });

  it('records the checkout and HOME by their real paths', () => {
    symlinkSync(cwd, join(root, 'link'));
    symlinkSync(home, join(root, 'home-link'));
    const r = residueSnapshot(join(root, 'link'), join(root, 'home-link'), 'linux');
    expect(r.cwd).toBe(cwd);
    expect(r.home?.dir).toBe(home);
  });
});

describe('the residue record the crash sweep reads (#391)', () => {
  let root: string;
  let cwd: string;
  let home: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-record-')));
    cwd = join(root, 'w', 'cwd');
    home = join(root, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const json = (o: unknown) => JSON.parse(JSON.stringify(o)) as unknown;

  it('reads back what it wrote', () => {
    writeFileSync(join(cwd, 'package.json'), '{}');
    writeFileSync(join(home, '.bashrc'), '');
    const r = residueSnapshot(cwd, home, 'linux');
    expect(r.ancestors?.map((a) => a.dir)).toContain(join(root, 'w'));
    expect(residueFromRecord(json(residueRecord(r)), home)).toEqual(r);
    const bare = { cwd, before: new Set<string>() };
    expect(residueFromRecord(residueRecord(bare), undefined)).toEqual(bare);
  });

  it('trusts no record that names a relative dir or a path its list does not have', () => {
    const ok = { cwd, before: [] };
    for (const bad of [
      null,
      'x',
      { cwd: 'w', before: [] },
      { cwd, before: ['src/main.ts'] },
      { ...ok, ancestors: [{ dir: '/a', before: ['../x'] }] },
      { ...ok, ancestors: [{ dir: 'a', before: [] }] },
      { ...ok, ancestors: {} },
      { ...ok, home: { dir: home, before: ['.config/gh/hosts.yml'] } },
    ]) {
      expect(residueFromRecord(bad, home), JSON.stringify(bad)).toBeUndefined();
    }
  });

  it('removes nothing in an unrelated dir a forged record names as an ancestor', () => {
    const unrelated = join(root, 'unrelated');
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, '.mcp.json'), '');
    const rec = residueRecord(residueSnapshot(cwd, home, 'linux'));
    rec.ancestors = [...(rec.ancestors ?? []), { dir: unrelated, before: [] }];
    const r = residueFromRecord(json(rec), home);
    expect(r?.ancestors?.map((a) => a.dir)).not.toContain(unrelated);
    if (r)
      removeSandboxResidue(
        r,
        liveMountCheck(() => [''], 'linux'),
      );
    expect(existsSync(join(unrelated, '.mcp.json'))).toBe(true);
    // An ancestor the record lacks is not cleaned with a guessed snapshot: it is skipped.
    const lacking = residueRecord(residueSnapshot(cwd, home, 'linux'));
    lacking.ancestors = [];
    expect(residueFromRecord(json(lacking), home)?.ancestors).toEqual([]);
  });

  it("trusts no record whose HOME is not the sweeper's, nor a symlinked checkout or HOME", () => {
    const rec = json(residueRecord(residueSnapshot(cwd, home, 'linux')));
    const other = join(root, 'other-home');
    mkdirSync(other);
    expect(residueFromRecord(rec, other)).toBeUndefined();
    expect(residueFromRecord(rec, undefined)).toBeUndefined();
    // A session with no HOME, read back by a sweeper that has one: not its record either.
    const homeless = json(residueRecord(residueSnapshot(cwd, undefined, 'linux')));
    expect(residueFromRecord(homeless, home)).toBeUndefined();
    // The sweeper's HOME through a link compares after symlinks.
    symlinkSync(home, join(root, 'home-link'));
    expect(residueFromRecord(rec, join(root, 'home-link'))).toBeDefined();
    // The checkout, then HOME, swapped for a link to where it went.
    for (const dir of [cwd, home]) {
      renameSync(dir, `${dir}-real`);
      symlinkSync(`${dir}-real`, dir);
      expect(residueFromRecord(rec, home), dir).toBeUndefined();
      rmSync(dir);
      renameSync(`${dir}-real`, dir);
    }
    expect(residueFromRecord(rec, home)).toBeDefined();
  });
});

describe("the empty read-only `config.lock` a crash leaves in the repo's git dir (#395)", () => {
  let root: string;
  let home: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-config-lock-')));
    home = join(root, 'home');
    mkdirSync(home);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const none = () => liveMountCheck(() => [''], 'linux');
  /** No process has it open. */
  const free = () => false;
  /**
   * Removes `lock` with the live open-file check (`remove`, returning what it removed), and
   * expects it removed, unless this host's check counts every such lock as open
   * (`openCheckBlocker`: off Linux, or an unreadable process of this user's it can't explain,
   * never in CI on Linux, where it throws): then expects it kept, says why on stderr, and returns
   * true.
   */
  const keptHere = (lock: string, remove: () => string[]): boolean => {
    const blocked = openCheckBlocker();
    const removed = remove();
    if (blocked === undefined) {
      expect(removed).toContain(lock);
      return false;
    }
    if (process.platform === 'linux') console.error(`#395 the lock stays on this host: ${blocked}`);
    expect(removed).not.toContain(lock);
    expect(existsSync(lock)).toBe(true);
    return true;
  };
  /** What bubblewrap leaves when Claude Code dies mid-command: an empty 0444 file. */
  const leaveLock = (gitDir: string, content = '', mode = 0o444) => {
    const lock = join(gitDir, 'config.lock');
    writeFileSync(lock, content, { flag: 'wx' });
    chmodSync(lock, mode);
    return lock;
  };

  it("finds the repo's common git dir for a main checkout, a linked worktree and a separate one", () => {
    const { repo, wt } = gitRepo(root);
    expect(gitCommonDir(repo)).toBe(join(repo, '.git'));
    expect(gitCommonDir(wt)).toBe(join(repo, '.git'));
    const sep = join(root, 'sep');
    const g = join(root, 'g');
    mkdirSync(sep);
    mkdirSync(g);
    writeFileSync(join(sep, '.git'), 'gitdir: ../g\n');
    expect(gitCommonDir(sep)).toBe(g);
    expect(gitCommonDir(home)).toBeUndefined();
  });

  it('removes it after a crash in a linked worktree, and `git config` writes work again', () => {
    const { repo, wt } = gitRepo(root);
    const r = residueSnapshot(wt, home, 'linux');
    expect(r.configLockDir).toBe(join(repo, '.git'));
    const lock = leaveLock(join(repo, '.git'));
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const config = () =>
      execFileSync('git', ['-C', repo, 'config', 'tacet.test', '1'], { env, stdio: 'pipe' });
    expect(config).toThrow();
    if (keptHere(lock, () => removeSandboxResidue(r, none()).removed)) return;
    expect(existsSync(lock)).toBe(false);
    expect(config).not.toThrow();
  });

  it('removes it from a main checkout too', () => {
    const { repo } = gitRepo(root);
    const r = residueSnapshot(repo, home, 'linux');
    const lock = leaveLock(join(repo, '.git'));
    if (keptHere(lock, () => removeSandboxResidue(r, none()).removed)) return;
    expect(existsSync(lock)).toBe(false);
  });

  it('never removes, by mode and size, a lock git holds: one with content, one that is writable', () => {
    const { repo, wt } = gitRepo(root);
    const gitDir = join(repo, '.git');
    const r = residueSnapshot(wt, home, 'linux');
    for (const [content, mode] of [
      ['[core]\n', 0o444],
      ['', 0o644],
      ['', 0o600],
      ['', 0o200],
      ['', 0o464],
      ['', 0o446],
    ] as const) {
      const lock = leaveLock(gitDir, content, mode);
      expect(removeSandboxResidue(r, none()).removed, `${mode} ${content}`).toEqual([]);
      expect(removeSandboxConfigLock(gitDir, none()), `${mode} ${content}`).toBe('kept');
      expect(existsSync(lock)).toBe(true);
      expect(lstatSync(lock).mode & 0o777).toBe(mode);
      rmSync(lock);
    }
  });

  it('never removes one a live git holds open, under the default umask or `umask 0222` (real git)', async (ctx) => {
    // `git config -f <file>` takes `<file>.lock`, then opens `<file>` to read it: a FIFO with no
    // writer blocks it there, holding its lock open and still empty.
    if (process.platform !== 'linux') ctx.skip();
    for (const mask of ['0022', '0222']) {
      const dir = join(root, `fifo-${mask}`);
      mkdirSync(dir);
      try {
        execFileSync('mkfifo', [join(dir, 'config')], { stdio: 'pipe' });
      } catch {
        ctx.skip();
      }
      const lock = join(dir, 'config.lock');
      const git = spawn(
        'sh',
        ['-c', `umask ${mask} && exec git config -f "$1" tacet.test 1`, 'sh', join(dir, 'config')],
        {
          env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
          stdio: 'ignore',
        },
      );
      const ended = new Promise<void>((done) => git.once('exit', () => done()));
      try {
        const until = Date.now() + 10_000;
        while (!existsSync(lock) && git.exitCode === null && Date.now() < until) {
          await new Promise((r) => setTimeout(r, 20));
        }
        if (!existsSync(lock)) ctx.skip();
        const st = lstatSync(lock);
        expect(st.size).toBe(0);
        // Under `umask 0222` mode and size alone would take it for the sandbox's.
        if (mask === '0222') expect(st.mode & 0o777).toBe(0o444);
        expect(removeSandboxConfigLock(dir, none()), mask).toBe('kept');
        expect(liveOpenCheck()({ dev: st.dev, ino: st.ino, path: lock })).toBe(true);
        expect(existsSync(lock)).toBe(true);
      } finally {
        // SIGTERM: git removes its own lock as it exits.
        git.kill('SIGTERM');
        await ended;
      }
      expect(existsSync(lock)).toBe(false);
    }
  });

  it("keeps it while the repo's `config` has no write bit: git gives its lock that mode", () => {
    const { repo } = gitRepo(root);
    const gitDir = join(repo, '.git');
    const config = join(gitDir, 'config');
    const lock = leaveLock(gitDir);
    for (const mode of [0o444, 0o400, 0o555, 0o000]) {
      chmodSync(config, mode);
      // Kept before any process is asked about.
      expect(
        removeSandboxConfigLock(gitDir, none(), () => expect.fail('asked')),
        `${mode}`,
      ).toBe('kept');
      expect(existsSync(lock)).toBe(true);
    }
    // Any write bit, or no `config` at all: the other rules decide.
    chmodSync(config, 0o644);
    expect(removeSandboxConfigLock(gitDir, none(), free)).toBe('removed');
    leaveLock(gitDir);
    rmSync(config);
    expect(removeSandboxConfigLock(gitDir, none(), free)).toBe('removed');
    // A link, by `lstat`: git takes its lock beside the link's target, not here.
    writeFileSync(join(root, 'target'), '');
    chmodSync(join(root, 'target'), 0o444);
    symlinkSync(join(root, 'target'), config);
    leaveLock(gitDir);
    expect(removeSandboxConfigLock(gitDir, none(), free)).toBe('removed');
  });

  it("keeps a live git's lock in a repo whose `config` has no write bit, under the normal umask (real git)", async (ctx) => {
    // `git config` takes `config.lock` (0666 less the umask), reads `config`, then `chmod`s the
    // lock to the config's mode before it writes it: `strace` delays the return of that `chmod`,
    // holding git with its lock 0444 and empty.
    if (process.platform !== 'linux') ctx.skip();
    if (spawnSync('strace', ['-V'], { stdio: 'ignore' }).status !== 0) ctx.skip();
    const { repo } = gitRepo(root);
    const gitDir = join(repo, '.git');
    chmodSync(join(gitDir, 'config'), 0o444);
    const lock = join(gitDir, 'config.lock');
    const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
    const chmods = '/^(chmod|fchmodat2?)$';
    const git = spawn(
      'strace',
      [
        '-qq',
        '-o',
        '/dev/null',
        '-e',
        `trace=${chmods}`,
        '-e',
        `inject=${chmods}:delay_exit=2000000`,
        'git',
        '-C',
        repo,
        'config',
        'tacet.test',
        '1',
      ],
      { env, stdio: 'ignore' },
    );
    const ended = new Promise<void>((done) => git.once('exit', () => done()));
    const held = () => {
      try {
        return (lstatSync(lock).mode & 0o777) === 0o444;
      } catch {
        return false;
      }
    };
    try {
      const until = Date.now() + 10_000;
      while (!held() && git.exitCode === null && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // No `strace` that may trace here (ptrace denied, say): nothing to see.
      if (!held()) ctx.skip();
      expect(lstatSync(lock).size).toBe(0);
      // Mode and size alone would take it for the sandbox's, and so would an open-file check
      // that can't see git: the `config` rule keeps it by itself.
      expect(removeSandboxConfigLock(gitDir, none(), free)).toBe('kept');
      expect(removeSandboxConfigLock(gitDir, none())).toBe('kept');
      expect(existsSync(lock)).toBe(true);
    } finally {
      await ended;
    }
    expect(existsSync(lock)).toBe(false);
    expect(execFileSync('git', ['-C', repo, 'config', 'tacet.test'], { env }).toString()).toBe(
      '1\n',
    );
  }, 20_000);

  it('keeps one that some process has open, or when that cannot be told', () => {
    const { repo } = gitRepo(root);
    const gitDir = join(repo, '.git');
    const lock = leaveLock(gitDir);
    const id = lstatSync(lock);
    const asked: number[] = [];
    expect(
      removeSandboxConfigLock(gitDir, none(), (f) => {
        asked.push(f.ino);
        return true;
      }),
    ).toBe('kept');
    expect(asked).toEqual([id.ino]);
    expect(
      removeSandboxConfigLock(gitDir, none(), () => {
        throw new Error('no /proc');
      }),
    ).toBe('kept');
    expect(existsSync(lock)).toBe(true);
    // Only asked when it is a candidate: a writable lock never walks `/proc`.
    chmodSync(lock, 0o644);
    expect(removeSandboxConfigLock(gitDir, none(), () => expect.fail('asked'))).toBe('kept');
    chmodSync(lock, 0o444);
    expect(removeSandboxConfigLock(gitDir, none(), free)).toBe('removed');
  });

  it("never removes another user's, nor one when this user's uid can't be told", () => {
    const { repo } = gitRepo(root);
    const gitDir = join(repo, '.git');
    const lock = leaveLock(gitDir);
    const me = lstatSync(lock).uid;
    expect(removeSandboxConfigLock(gitDir, none(), free, me + 1)).toBe('kept');
    expect(removeSandboxConfigLock(gitDir, none(), free, null)).toBe('kept');
    expect(existsSync(lock)).toBe(true);
    if (process.getuid?.() === 0) {
      chownSync(lock, 12345, 12345);
      expect(removeSandboxConfigLock(gitDir, none(), free)).toBe('kept');
      expect(existsSync(lock)).toBe(true);
    }
  });

  describe('the open-file check, over every live process', () => {
    const fail = (code: string) => Object.assign(new Error(code), { code });
    const ME = 1000;
    /** A `/proc/<pid>/status` text: its ids (all four the same unless given) and capability sets. */
    const status = (o: {
      uid?: number | number[];
      gid?: number | number[];
      prm?: string;
      eff?: string;
    }) => {
      const four = (v: number | number[] | undefined, d: number) =>
        (Array.isArray(v) ? v : [v ?? d, v ?? d, v ?? d, v ?? d]).join('\t');
      return [
        'Name:\tx',
        `Uid:\t${four(o.uid, ME)}`,
        `Gid:\t${four(o.gid, ME)}`,
        `CapPrm:\t${o.prm ?? '0000000000000000'}`,
        `CapEff:\t${o.eff ?? '0000000000000000'}`,
        '',
      ].join('\n');
    };
    const LOCK = { dev: 7, ino: 42, path: '/r/.git/config.lock' };
    const OTHER = { dev: 7, ino: 43 };
    type Fd = { dev: number; ino: number; link?: string | Error; stat?: Error };
    type Entry = string[] | Fd | string | Error;
    /**
     * A `/p` holding `entries`: a list for a directory, text for a file, an id for an fd (whose
     * link names the lock's path unless `link` says otherwise, and whose `stat` throws `stat`).
     * Owners by path (this user's by default); `stated` collects the fds `stat`ed.
     */
    const fakeFd = (
      entries: Record<string, Entry>,
      owners: Record<string, number | Error> = {},
      stated: string[] = [],
    ): FdReader => {
      const get = (p: string) => {
        const e = entries[p];
        if (e === undefined) throw fail('ENOENT');
        if (e instanceof Error) throw e;
        return e;
      };
      return {
        list: (p) => {
          const v = get(p);
          if (!Array.isArray(v)) throw fail('ENOTDIR');
          return v;
        },
        read: (p) => {
          const v = get(p);
          if (typeof v !== 'string') throw fail('EISDIR');
          return v;
        },
        owner: (p) => {
          const o = owners[p];
          if (o instanceof Error) throw o;
          return o ?? ME;
        },
        link: (p) => {
          const v = get(p);
          if (Array.isArray(v) || typeof v === 'string') throw fail('EINVAL');
          if (v.link instanceof Error) throw v.link;
          return v.link ?? LOCK.path;
        },
        id: (p) => {
          const v = get(p);
          if (Array.isArray(v) || typeof v === 'string') throw fail('EINVAL');
          stated.push(p);
          if (v.stat) throw v.stat;
          return { dev: v.dev, ino: v.ino };
        },
      };
    };
    const check = (
      entries: Record<string, Entry>,
      owners?: Record<string, number | Error>,
      uid: number | null = ME,
    ) => liveOpenCheck('/p', fakeFd(entries, owners), uid, 'linux')(LOCK);

    it('finds a process that has it open, and none where none has', () => {
      const base = {
        '/p': ['self', '1', '2'],
        '/p/1/fd': ['0', '3'],
        '/p/1/fd/0': OTHER,
        '/p/1/fd/3': OTHER,
      };
      expect(check({ ...base, '/p/2/fd': ['5'], '/p/2/fd/5': LOCK })).toBe(true);
      expect(check({ ...base, '/p/2/fd': ['5'], '/p/2/fd/5': OTHER })).toBe(false);
      // An fd closed meanwhile, and a process gone meanwhile, are left out.
      expect(check({ ...base, '/p/2/fd': ['5'], '/p/2/fd/5': fail('ENOENT') })).toBe(false);
      expect(check({ '/p': ['1'], '/p/1/fd': fail('ENOENT'), '/p/1/task': fail('ENOENT') })).toBe(
        false,
      );
    });

    it("reads a process through its threads, and keeps it for one of this user's it can't read", () => {
      const denied = { '/p': ['1'], '/p/1/fd': fail('EACCES'), '/p/1/task': ['1', '2'] };
      const thread = (t: string, state: string) => ({
        [`/p/1/task/${t}/fd`]: fail('EACCES'),
        [`/p/1/task/${t}/stat`]: `${t} (a) ${state} 1`,
      });
      // A thread that reads: by its table.
      expect(
        check({
          ...denied,
          ...thread('1', 'Z'),
          '/p/1/task/2/fd': ['3'],
          '/p/1/task/2/fd/3': LOCK,
        }),
      ).toBe(true);
      expect(
        check({
          ...denied,
          ...thread('1', 'Z'),
          '/p/1/task/2/fd': ['3'],
          '/p/1/task/2/fd/3': OTHER,
        }),
      ).toBe(false);
      // Every thread a zombie: it holds nothing.
      expect(check({ ...denied, ...thread('1', 'Z'), ...thread('2', 'X') })).toBe(false);
      // A live thread of this user's that can't be read: unknown, kept.
      expect(check({ ...denied, ...thread('1', 'Z'), ...thread('2', 'S') })).toBe(true);
      // Another user's (or root's, for one that is not dumpable): left out.
      expect(check({ ...denied, ...thread('1', 'S'), ...thread('2', 'S') }, { '/p/1': 0 })).toBe(
        false,
      );
      // For root, one with permitted capabilities beyond root's effective ones (the kernel hides
      // its open files as another user's); only root's effective set counts, not its permitted.
      const capped = (theirs: string) => ({
        ...denied,
        ...thread('1', 'S'),
        ...thread('2', 'S'),
        '/p/self/status': status({ uid: 0, prm: '000001ffffffffff', eff: '000001fffef7ffff' }),
        '/p/1/status': status({ uid: 0, prm: theirs }),
      });
      const owned = { '/p/1': 0, '/p/1/fd': 0 };
      expect(check(capped('000001ffffffffff'), owned, 0)).toBe(false);
      expect(check(capped('000001fffef7ffff'), owned, 0)).toBe(true);
      expect(check(capped('0000000000000000'), owned, 0)).toBe(true);
      expect(
        check({ ...capped('000001ffffffffff'), '/p/self/status': fail('EACCES') }, owned, 0),
      ).toBe(true);
      expect(
        check({ ...capped('000001ffffffffff'), '/p/1/status': fail('EACCES') }, owned, 0),
      ).toBe(true);
      // Threads that can't be listed: kept for this user's, left out for another's.
      expect(check({ '/p': ['1'], '/p/1/fd': fail('EACCES'), '/p/1/task': fail('EACCES') })).toBe(
        true,
      );
      expect(
        check(
          { '/p': ['1'], '/p/1/fd': fail('EACCES'), '/p/1/task': fail('EACCES') },
          { '/p/1': 0 },
        ),
      ).toBe(false);
      // An fd that can't be read: the table is unread.
      expect(
        check({
          '/p': ['1'],
          '/p/1/fd': ['3'],
          '/p/1/fd/3': fail('EACCES'),
          '/p/1/task': fail('EACCES'),
        }),
      ).toBe(true);
    });

    it("leaves out one of this user's the kernel hides by design (GitHub's runner)", () => {
      // GitHub's Ubuntu runner, as its non-root `runner`, has two: the user's `(sd-pam)`, not
      // dumpable, and `systemd --user`, with `CAP_WAKE_ALARM` permitted. Each kept every lock.
      const sdPam = (fdOwner: number | Error, theirs = status({}), mine = status({})) =>
        check(
          {
            '/p': ['1'],
            '/p/self/status': mine,
            '/p/1/fd': fail('EACCES'),
            '/p/1/task': ['1'],
            '/p/1/task/1/fd': fail('EACCES'),
            '/p/1/task/1/stat': '1 ((sd-pam)) S 1',
            '/p/1/status': theirs,
          },
          { '/p/1/fd': fdOwner },
        );
      // Not dumpable: `/proc/<pid>` stays the user's, its `fd` goes to root (or its user
      // namespace's root). Left out; but not on an `fd` of the user's, nor one whose owner is
      // unknown, nor where this user's uid can't be told.
      expect(sdPam(0)).toBe(false);
      expect(sdPam(65534)).toBe(false);
      expect(sdPam(ME)).toBe(true);
      expect(sdPam(fail('EACCES'))).toBe(true);
      // The owner alone tells it, even where its `status` reads but its ids don't parse (fewer
      // than four fields), so the credentials can't.
      expect(sdPam(0, 'Name:\tx\nUid:\t1000\t1000\nGid:\t1000\nCapPrm:\t0\nCapEff:\t0\n')).toBe(
        false,
      );
      expect(sdPam(ME, 'Name:\tx\nUid:\t1000\t1000\nGid:\t1000\nCapPrm:\t0\nCapEff:\t0\n')).toBe(
        true,
      );
      // With `CAP_SYS_PTRACE` this process may read one that is not dumpable: one it still can't
      // read is not explained, so it counts, whoever owns its `fd`.
      const ptrace = status({ eff: '0000000000080000' });
      expect(sdPam(0, status({}), ptrace)).toBe(true);
      expect(sdPam(65534, status({ gid: 118 }), ptrace)).toBe(true);
      expect(
        liveOpenCheck(
          '/p',
          fakeFd(
            {
              '/p': ['1'],
              '/p/1/fd': fail('EACCES'),
              '/p/1/task': fail('EACCES'),
            },
            { '/p/1/fd': 0 },
          ),
          null,
          'linux',
        )(LOCK),
      ).toBe(true);
      // A process whose `fd` lists but whose links can't be read (`EACCES`), for no reason but
      // its credentials.
      const hidden = (theirs: string, mine = status({})) =>
        check({
          '/p': ['1', '2'],
          '/p/self/status': mine,
          '/p/1/fd': ['0', '3'],
          '/p/1/fd/0': { ...OTHER, link: fail('EACCES') },
          '/p/1/fd/3': { ...OTHER, link: fail('EACCES') },
          '/p/1/task': ['1'],
          '/p/1/task/1/fd': ['0', '3'],
          '/p/1/task/1/fd/0': { ...OTHER, link: fail('EACCES') },
          '/p/1/task/1/fd/3': { ...OTHER, link: fail('EACCES') },
          '/p/1/task/1/stat': '1 (a) S 1',
          '/p/1/status': theirs,
          '/p/2/fd': ['5'],
          '/p/2/fd/5': OTHER,
        });
      // Another group (real, effective or saved), another real or saved uid: hidden, left out.
      expect(hidden(status({ gid: 118 }))).toBe(false);
      expect(hidden(status({ gid: [ME, ME, 118, ME] }))).toBe(false);
      expect(hidden(status({ uid: [0, ME, ME, ME] }))).toBe(false);
      expect(hidden(status({ uid: [ME, ME, 0, ME] }))).toBe(false);
      // Permitted capabilities beyond this process's effective ones (file or ambient ones;
      // `systemd --user` on the runner: `CAP_WAKE_ALARM`).
      expect(hidden(status({ prm: '0000000000002000' }))).toBe(false);
      expect(hidden(status({ prm: '0000000800000000' }))).toBe(false);
      // Its file-system ids alone differ: the kernel does not compare those, so it counts.
      expect(hidden(status({ gid: [ME, ME, ME, 118] }))).toBe(true);
      // The same ids and no capability more: unreadable for no reason the check can see, kept.
      expect(hidden(status({}))).toBe(true);
      expect(hidden(status({ prm: '0000000000002000' }), status({ eff: '0000000000002000' }))).toBe(
        true,
      );
      // With `CAP_SYS_PTRACE` this process may read any: one it still can't read counts.
      expect(hidden(status({ gid: 118 }), status({ eff: '0000000000080000' }))).toBe(true);
      // Either `status` unread or garbled: it counts.
      expect(hidden(status({ gid: 118 }), 'Name:\tnode\n')).toBe(true);
      expect(hidden('Name:\tx\nUid:\t1000\n')).toBe(true);
      // And it still counts when it has the lock open in a table that reads.
      expect(
        check({
          '/p': ['1'],
          '/p/self/status': status({}),
          '/p/1/fd': ['3'],
          '/p/1/fd/3': LOCK,
          '/p/1/status': status({ gid: 118 }),
        }),
      ).toBe(true);
    });

    it('stats only an fd whose link names a file of its name, so no other file system is asked', () => {
      const stated: string[] = [];
      const at = (fds: Record<string, Fd>) =>
        liveOpenCheck(
          '/p',
          fakeFd(
            {
              '/p': ['1'],
              '/p/1/fd': Object.keys(fds),
              ...Object.fromEntries(Object.entries(fds).map(([n, v]) => [`/p/1/fd/${n}`, v])),
            },
            {},
            stated,
          ),
          ME,
          'linux',
        )(LOCK);
      // Another file (say on a hung NFS mount), a socket, a pipe: never `stat`ed.
      const hung = { ...LOCK, link: '/mnt/nfs/file', stat: fail('EIO') };
      expect(
        at({
          '0': hung,
          '1': { ...OTHER, link: 'socket:[123]' },
          '2': { ...OTHER, link: 'pipe:[9]' },
          '3': { ...OTHER, link: '/r/.git/config.lock.bak' },
        }),
      ).toBe(false);
      expect(stated).toEqual([]);
      // Its own path, or the name alone (a sandbox's mount namespace names the path its way).
      expect(at({ '0': hung, '3': LOCK })).toBe(true);
      expect(at({ '4': { ...LOCK, link: '/newroot/r/.git/config.lock' } })).toBe(true);
      expect(at({ '4': { ...OTHER, link: '/other/.git/config.lock' } })).toBe(false);
      expect(stated).toEqual(['/p/1/fd/3', '/p/1/fd/4', '/p/1/fd/4']);
      // Closed between the listing and the read: left out.
      expect(at({ '5': { ...LOCK, link: fail('ENOENT') } })).toBe(false);
    });

    it("keeps it while one of this user's has an fd of its name whose link or file can't be read", () => {
      const one = (fd: Fd, owners?: Record<string, number | Error>) =>
        check(
          {
            '/p': ['1'],
            '/p/1/fd': ['3'],
            '/p/1/fd/3': fd,
            '/p/1/task': ['1'],
            '/p/1/task/1/fd': ['3'],
            '/p/1/task/1/fd/3': fd,
            '/p/1/task/1/stat': '1 (a) S 1',
          },
          owners,
        );
      for (const code of ['ESTALE', 'EIO', 'EACCES']) {
        expect(one({ ...OTHER, stat: fail(code) }), code).toBe(true);
        expect(one({ ...OTHER, link: fail(code) }), code).toBe(true);
        expect(one({ ...OTHER, stat: fail(code) }, { '/p/1': 0 }), code).toBe(false);
      }
    });

    it('reads an empty `fd` through the threads (root sees one once the main thread exits)', () => {
      const leaderGone = {
        '/p': ['1'],
        '/p/1/fd': [],
        '/p/1/task': ['1', '2'],
        '/p/1/task/1/fd': [],
        '/p/1/task/1/stat': '1 (a) Z 1',
      };
      expect(check({ ...leaderGone, '/p/1/task/2/fd': ['3'], '/p/1/task/2/fd/3': LOCK })).toBe(
        true,
      );
      expect(check({ ...leaderGone, '/p/1/task/2/fd': ['3'], '/p/1/task/2/fd/3': OTHER })).toBe(
        false,
      );
      // No fd anywhere: it holds nothing.
      expect(check({ ...leaderGone, '/p/1/task/2/fd': [] })).toBe(false);
      // A live thread that can't be read: kept for this user's, left out for another's.
      const denied = {
        ...leaderGone,
        '/p/1/task/2/fd': fail('EACCES'),
        '/p/1/task/2/stat': '2 (a) S 1',
      };
      expect(check(denied)).toBe(true);
      expect(check(denied, { '/p/1': 0 })).toBe(false);
      // Threads that can't be listed: unknown, as for an `fd` that can't be listed.
      expect(check({ '/p': ['1'], '/p/1/fd': [], '/p/1/task': fail('EACCES') })).toBe(true);
      expect(check({ '/p': ['1'], '/p/1/fd': [], '/p/1/task': fail('ENOENT') })).toBe(false);
    });

    it('reads only the first thread table that is not empty (separate fd tables are rare)', () => {
      const own = {
        '/p': ['1'],
        '/p/1/fd': fail('EACCES'),
        '/p/1/task': ['1', '2'],
        '/p/1/task/1/fd': ['3'],
        '/p/1/task/2/fd': ['4'],
      };
      expect(check({ ...own, '/p/1/task/1/fd/3': OTHER, '/p/1/task/2/fd/4': LOCK })).toBe(false);
      expect(check({ ...own, '/p/1/task/1/fd/3': LOCK, '/p/1/task/2/fd/4': OTHER })).toBe(true);
    });

    it("counts everything as open where `/proc` can't be listed, or off Linux", () => {
      expect(check({})).toBe(true);
      expect(liveOpenCheck('/p', fakeFd({ '/p': [] }), ME, 'darwin')(LOCK)).toBe(true);
    });

    it('reads the real `/proc`: this process has its own open file open', () => {
      if (process.platform !== 'linux') return;
      const file = join(root, 'config.lock');
      writeFileSync(file, '');
      const st = lstatSync(file);
      const id = { dev: st.dev, ino: st.ino, path: file };
      // The real `/proc`, listing only this process: another process of this user's on the host
      // that can't be read would otherwise count as holding it.
      const self: FdReader = {
        list: (p) => (p === '/proc' ? [String(process.pid)] : readdirSync(p)),
        read: (p) => readFileSync(p, 'utf8'),
        link: (p) => readlinkSync(p),
        owner: (p) => statSync(p).uid,
        id: (p) => {
          const s = statSync(p);
          return { dev: s.dev, ino: s.ino };
        },
      };
      expect(liveOpenCheck('/proc', self)(id)).toBe(false);
      // What the check finds on this host that it can't read, and how it takes each: a record
      // in the test log of what a host such as GitHub's runner has (#395).
      const unread = unreadableProcesses();
      if (unread.length > 0) {
        console.log(
          `#395 unreadable processes of this user's: ${unread
            .map((p) => `${p.pid} ${p.name} [${p.ids}] ${p.hidden ? 'left out' : 'counts'}`)
            .join('; ')}`,
        );
      }
      const fd = openSync(file, 'r');
      try {
        expect(liveOpenCheck('/proc', self)(id)).toBe(true);
        // Every process: more can only hold it.
        expect(liveOpenCheck()(id)).toBe(true);
      } finally {
        closeSync(fd);
      }
    });
  });

  describe('once the checkout is gone', () => {
    const json = (o: unknown) => JSON.parse(JSON.stringify(o)) as unknown;

    it('removes the lock while the repo still lists the worktree', () => {
      const { repo, wt } = gitRepo(root);
      const gitDir = join(repo, '.git');
      const rec = residueRecord(residueSnapshot(wt, home, 'linux'));
      const lock = leaveLock(gitDir);
      rmSync(wt, { recursive: true, force: true });
      expect(namesGoneWorktree(gitDir, wt)).toBe(true);
      const r = residueFromRecord(json(rec), home);
      expect(r).toEqual({ cwd: wt, before: new Set(), configLockDir: gitDir });
      if (!r) return;
      expect(removeSandboxResidue(r, none(), undefined, free)).toEqual({
        removed: [lock],
        skipped: [],
      });
      expect(existsSync(lock)).toBe(false);
      // Still under the record's HOME rule.
      expect(residueFromRecord(json(rec), join(root, 'elsewhere'))).toBeUndefined();
    });

    it('leaves it where the repo no longer lists the worktree, or does not look like one', () => {
      const { repo, wt } = gitRepo(root);
      const gitDir = join(repo, '.git');
      const rec = residueRecord(residueSnapshot(wt, home, 'linux'));
      leaveLock(gitDir);
      rmSync(wt, { recursive: true, force: true });
      // Another checkout's entry does not stand for this one.
      expect(namesGoneWorktree(gitDir, join(root, 'wts', 'other'))).toBe(false);
      // A dir that is not a git common dir, though it names the worktree.
      const fake = join(root, 'fake');
      mkdirSync(join(fake, 'worktrees', 'wt'), { recursive: true });
      writeFileSync(join(fake, 'worktrees', 'wt', 'gitdir'), `${join(wt, '.git')}\n`);
      expect(namesGoneWorktree(fake, wt)).toBe(false);
      writeFileSync(join(fake, 'HEAD'), 'ref: refs/heads/main\n');
      mkdirSync(join(fake, 'refs'));
      expect(namesGoneWorktree(fake, wt)).toBe(false);
      mkdirSync(join(fake, 'objects'));
      expect(namesGoneWorktree(fake, wt)).toBe(true);
      // `git worktree prune` (and `git worktree remove`) take the entry away: the gap.
      execFileSync('git', ['-C', repo, 'worktree', 'prune'], {
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        stdio: 'pipe',
      });
      expect(namesGoneWorktree(gitDir, wt)).toBe(false);
      expect(residueFromRecord(json(rec), home)).toBeUndefined();
      expect(existsSync(join(gitDir, 'config.lock'))).toBe(true);
      // A record with no lock dir, for a gone checkout: not a record.
      expect(residueFromRecord(json({ ...rec, configLockDir: undefined }), home)).toBeUndefined();
    });

    it('takes nothing from a main checkout that is gone, its `.git` with it', () => {
      const { repo } = gitRepo(root);
      const rec = residueRecord(residueSnapshot(repo, home, 'linux'));
      rmSync(repo, { recursive: true, force: true });
      expect(residueFromRecord(json(rec), home)).toBeUndefined();
    });
  });

  it('never removes one that was there when the session started', () => {
    const { repo, wt } = gitRepo(root);
    const lock = leaveLock(join(repo, '.git'));
    const r = residueSnapshot(wt, home, 'linux');
    expect(r.configLockDir).toBeUndefined();
    expect(removeSandboxResidue(r, none()).removed).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });

  it('never removes a link, nor a directory, by that name', () => {
    const { repo, wt } = gitRepo(root);
    const gitDir = join(repo, '.git');
    const r = residueSnapshot(wt, home, 'linux');
    const target = join(root, 'target');
    writeFileSync(target, '');
    chmodSync(target, 0o444);
    symlinkSync(target, join(gitDir, 'config.lock'));
    expect(removeSandboxResidue(r, none()).removed).toEqual([]);
    expect(lstatSync(join(gitDir, 'config.lock')).isSymbolicLink()).toBe(true);
    expect(existsSync(target)).toBe(true);
    rmSync(join(gitDir, 'config.lock'));
    mkdirSync(join(gitDir, 'config.lock'));
    expect(removeSandboxResidue(r, none()).removed).toEqual([]);
    expect(existsSync(join(gitDir, 'config.lock'))).toBe(true);
  });

  it('keeps one a live command holds as a mount point, and removes it on a later try', () => {
    const { repo, wt } = gitRepo(root);
    const r = residueSnapshot(wt, home, 'linux');
    const lock = leaveLock(join(repo, '.git'));
    const held = liveMountCheck(
      () => [`41 1 0:5 /null ${lock} ro,nosuid shared:2 - devtmpfs udev rw`],
      'linux',
    );
    const first = removeSandboxResidue(r, held);
    expect(first.skipped).toEqual([lock]);
    expect(first.removed).toEqual([]);
    expect(existsSync(lock)).toBe(true);
    // A check that can't tell keeps it too.
    expect(
      removeSandboxConfigLock(
        join(repo, '.git'),
        liveMountCheck(() => [], 'linux'),
      ),
    ).toBe('held');
    // The retry of what was held, once the command has ended.
    const later = removeSandboxResidue(r, none(), new Set(first.skipped), free);
    expect(later).toEqual({ removed: [lock], skipped: [] });
    expect(existsSync(lock)).toBe(false);
  });

  it('is not retried for an earlier try that kept other entries only', () => {
    const { repo, wt } = gitRepo(root);
    const r = residueSnapshot(wt, home, 'linux');
    const lock = leaveLock(join(repo, '.git'));
    expect(removeSandboxResidue(r, none(), new Set(['.vscode'])).removed).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });

  it('touches nothing in a git dir that became a symlink', () => {
    const { repo, wt } = gitRepo(root);
    const gitDir = join(repo, '.git');
    const r = residueSnapshot(wt, home, 'linux');
    renameSync(gitDir, `${gitDir}-real`);
    symlinkSync(`${gitDir}-real`, gitDir);
    const lock = leaveLock(`${gitDir}-real`);
    expect(removeSandboxResidue(r, none()).removed).toEqual([]);
    expect(existsSync(lock)).toBe(true);
  });

  it('records nothing off Linux, nor outside a repo', () => {
    const { wt } = gitRepo(root);
    expect(residueSnapshot(wt, home, 'darwin').configLockDir).toBeUndefined();
    expect(residueSnapshot(home, undefined, 'linux').configLockDir).toBeUndefined();
  });

  it("reads back from the record only as the checkout's own common git dir", () => {
    const { repo, wt } = gitRepo(root);
    const r = residueSnapshot(wt, home, 'linux');
    const json = (o: unknown) => JSON.parse(JSON.stringify(o)) as unknown;
    const rec = residueRecord(r);
    expect(rec.configLockDir).toBe(join(repo, '.git'));
    expect(residueFromRecord(json(rec), home)).toEqual(r);
    // A forged record naming another repo's git dir: ignored, so its lock is never touched.
    const other = join(root, 'other');
    mkdirSync(join(other, '.git'), { recursive: true });
    const lock = leaveLock(join(other, '.git'));
    const forged = residueFromRecord(json({ ...rec, configLockDir: join(other, '.git') }), home);
    expect(forged).toBeDefined();
    expect(forged?.configLockDir).toBeUndefined();
    if (forged) removeSandboxResidue(forged, none());
    expect(existsSync(lock)).toBe(true);
    // Not a string, or not absolute: not a record.
    expect(residueFromRecord(json({ ...rec, configLockDir: 1 }), home)).toBeUndefined();
    expect(residueFromRecord(json({ ...rec, configLockDir: 'repo/.git' }), home)).toBeUndefined();
  });
});
