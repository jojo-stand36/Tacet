import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { narrowedSandbox, SCRUB_WRITE_ROOTS, sessionSandbox, toolchainReads } from './narrow.js';
import { CLAUDE_TMP_BUDGET, releaseClaudeTmpdir } from './private-tmp.js';

const linux = process.platform === 'linux';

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
  rmSync(root, { recursive: true, force: true });
});

const dirs = (...ps: string[]): string[] => {
  for (const p of ps) mkdirSync(p, { recursive: true });
  return ps;
};

describe('toolchainReads', () => {
  it('re-opens a toolchain dir under HOME, and the prefix of its bin or shims', () => {
    const [nvm, pyenv, plain] = dirs(
      join(home, '.nvm', 'versions', 'node', 'v24', 'bin'),
      join(home, '.pyenv', 'shims'),
      join(home, 'scripts'),
    );
    const path = [nvm, pyenv, plain, '/usr/bin', 'relative/bin'].join(':');
    expect(toolchainReads(cwd, home, path).sort()).toEqual(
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
    expect(toolchainReads(cwd, home, `${local}:${own}`).sort()).toEqual(
      [local, join(home, '.local', 'lib'), own].sort(),
    );
  });

  it("re-opens rustup's home with Cargo's bin", () => {
    const [cargo, rustup] = dirs(join(home, '.cargo', 'bin'), join(home, '.rustup'));
    expect(toolchainReads(cwd, home, cargo).sort()).toEqual(
      [cargo, join(home, '.cargo'), rustup].sort(),
    );
    const [elsewhere, rh] = dirs(join(home, 'c', 'bin'), join(home, 'r'));
    expect(
      toolchainReads(cwd, home, elsewhere, { CARGO_HOME: join(home, 'c'), RUSTUP_HOME: rh }).sort(),
    ).toEqual([elsewhere, join(home, 'c'), rh].sort());
  });

  it('leaves out what is missing, inside the checkout, or not hidden', () => {
    const [inside] = dirs(join(cwd, 'node_modules', '.bin'));
    const missing = join(home, 'gone', 'bin');
    expect(toolchainReads(cwd, home, [inside, missing, '/usr/bin', '/bin'].join(':'))).toEqual([]);
    expect(toolchainReads(cwd, undefined, undefined)).toEqual([]);
  });

  it('gives both spellings of a toolchain reached through a link', () => {
    const [target] = dirs(join(home, 'real', 'tool', 'bin'));
    symlinkSync(join(home, 'real'), join(home, 'link'));
    const via = join(home, 'link', 'tool', 'bin');
    expect(toolchainReads(cwd, home, via).sort()).toEqual(
      [via, target, join(home, 'link', 'tool'), join(home, 'real', 'tool')].sort(),
    );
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
      // The checkout is in the temp dir here: that root is kept, and named.
      const tmpRoot = SCRUB_WRITE_ROOTS.find((r) => root.startsWith(`${realpathSync(r)}/`));
      if (tmpRoot) {
        expect(deny).not.toContain(tmpRoot);
        expect(n.kept).toEqual([{ root: tmpRoot, holds: 'the checkout' }]);
      }
      for (const r of ['/var', '/opt', '/run']) {
        if (r !== tmpRoot && readdirSync('/').includes(r.slice(1))) expect(deny).toContain(r);
      }
      // Never a root that does not exist: it would become a mount point on the host.
      for (const d of deny) expect(() => readdirSync(d)).not.toThrow(/ENOENT/);
    },
  );

  it.runIf(linux)("keeps the root that holds the sandbox's temp dir or the repo's .git", () => {
    const n = narrowedSandbox({ cwd: home, home, claudeTmp: '/var/tmp', path: '' });
    expect(n?.kept).toContainEqual({ root: '/var', holds: "the sandbox's temp dir" });
    expect(n?.settings.sandbox.filesystem.denyWrite).not.toContain('/var');
  });
});

describe.runIf(linux)('sessionSandbox', () => {
  it("gives a Bash session TMPDIR in the temp root and the sandbox's temp dir in HOME", () => {
    const s = sessionSandbox({ bash: true, cwd, home, env: { PATH: '/usr/bin' }, root });
    try {
      expect(s.tmpDir).toMatch(new RegExp(`^${root}/tacet-c-\\w{6}$`));
      expect(s.sandboxTmpDir).toMatch(new RegExp(`^${home}/\\.tacet-c-\\w{6}$`));
      expect(s.env).toEqual({ TMPDIR: s.tmpDir, CLAUDE_CODE_TMPDIR: s.sandboxTmpDir });
      expect(s.settings?.permissions.blockReadsOutsideWorkingDirectories).toBe(true);
      // Only the root that holds the checkout here (the temp dir) is named.
      expect(s.warnings.every((w) => /holds the checkout/.test(w))).toBe(true);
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
    const s = sessionSandbox({ bash: true, cwd, home: long, env: {}, root });
    try {
      expect(s.sandboxTmpDir).toBeUndefined();
      expect(s.env.CLAUDE_CODE_TMPDIR).toBe(s.tmpDir);
      expect(s.warnings[0]).toMatch(/^HOME .* too long/);
      expect(s.settings).toBeDefined();
      const none = sessionSandbox({ bash: true, cwd, home: undefined, env: {}, root });
      if (none.tmpDir) releaseClaudeTmpdir(none.tmpDir);
      expect(none.warnings[0]).toMatch(/no HOME/);
    } finally {
      if (s.tmpDir) releaseClaudeTmpdir(s.tmpDir);
    }
  });
});
