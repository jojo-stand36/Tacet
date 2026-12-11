import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ANCESTOR_PLACEHOLDERS,
  CHECKOUT_RESIDUE,
  HOME_PLACEHOLDERS,
  mainCheckout,
  placeholderSnapshot,
  removeSandboxPlaceholders,
  removeSandboxResidue,
  residueDirs,
  residueFromRecord,
  residueRecord,
  residueSnapshot,
  SANDBOX_ENV,
  SANDBOX_MOUNT_POINTS,
} from './placeholders.js';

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
    const removed = removeSandboxResidue(r);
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
      expect(removeSandboxResidue(r)).toEqual([]);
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
    const removed = removeSandboxResidue(r);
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
    expect(removeSandboxResidue(r)).toContain('.git');
    expect(existsSync(join(cwd, '.git'))).toBe(false);
  });

  it('never removes a `.git` that was there, has content, or has a HEAD', () => {
    // There before the session: kept, even empty.
    mkdirSync(join(cwd, '.git'));
    const had = residueSnapshot(cwd, undefined, 'linux');
    expect(had.gitMissing).toBeUndefined();
    removeSandboxResidue(had);
    expect(existsSync(join(cwd, '.git'))).toBe(true);
    rmSync(join(cwd, '.git'), { recursive: true });
    // Made during the session with something in it, or a repo (`git init`): kept.
    const r = residueSnapshot(cwd, undefined, 'linux');
    mkdirSync(join(cwd, '.git'));
    writeFileSync(join(cwd, '.git', 'HEAD'), '');
    removeSandboxResidue(r);
    expect(existsSync(join(cwd, '.git', 'HEAD'))).toBe(true);
    rmSync(join(cwd, '.git'), { recursive: true });
    mkdirSync(join(cwd, '.git', 'info'), { recursive: true });
    removeSandboxResidue(r);
    expect(existsSync(join(cwd, '.git', 'info'))).toBe(true);
  });
});

describe('the residue record the crash sweep reads (#391)', () => {
  it('reads back what it wrote', () => {
    const r = {
      cwd: '/w/cwd',
      before: new Set(['package.json', '.vscode']),
      gitMissing: true,
      ancestors: [{ dir: '/w', before: new Set(['.claude']) }],
      home: { dir: '/h', before: new Set(['.bashrc']) },
    };
    expect(residueFromRecord(JSON.parse(JSON.stringify(residueRecord(r))))).toEqual(r);
    const bare = { cwd: '/w/cwd', before: new Set<string>() };
    expect(residueFromRecord(residueRecord(bare))).toEqual(bare);
  });

  it('trusts no record that names a relative dir or a path its list does not have', () => {
    const ok = { cwd: '/w', before: [] };
    for (const bad of [
      null,
      'x',
      { cwd: 'w', before: [] },
      { cwd: '/w', before: ['src/main.ts'] },
      { ...ok, ancestors: [{ dir: '/a', before: ['../x'] }] },
      { ...ok, ancestors: [{ dir: 'a', before: [] }] },
      { ...ok, ancestors: {} },
      { ...ok, home: { dir: '/h', before: ['.config/gh/hosts.yml'] } },
    ]) {
      expect(residueFromRecord(bad), JSON.stringify(bad)).toBeUndefined();
    }
  });
});
