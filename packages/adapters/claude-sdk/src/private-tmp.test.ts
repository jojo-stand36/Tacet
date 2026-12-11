import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { residueRecord, residueSnapshot } from './placeholders.js';
import {
  CLAUDE_TMP_BUDGET,
  claudeTmpEnv,
  makeClaudeTmpdir,
  refuseSharedCwd,
  releaseClaudeTmpdir,
  releaseSessionResidue,
  sweepClaudeTmpdirs,
} from './private-tmp.js';

const linux = process.platform === 'linux';
const root0 = process.getuid?.() === 0;

let root: string;
beforeEach(() => {
  // Short, so a private dir fits Claude's budget.
  root = realpathSync(mkdtempSync(join(tmpdir(), 't326-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A pid that is certainly gone: a child that ran and was reaped. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ['-e', '']);
  return r.pid as number;
}

function ns(): string {
  return readlinkSync('/proc/self/ns/pid');
}

/** A `tacet-c-` dir as a host would have left it. */
function leftDir(name: string, owner?: object): string {
  const dir = join(root, name);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'f'), 'x');
  if (owner) writeFileSync(`${dir}.owner`, JSON.stringify(owner));
  return dir;
}

describe('refuseSharedCwd', () => {
  const env = { HOME: '/home/someone', TMPDIR: '/var/tmp/x' };
  it('refuses a shared dir, or one that holds it', () => {
    for (const cwd of ['/', '/tmp', tmpdir(), '/home/someone', '/home', '/var/tmp/x', '/var']) {
      expect(() => refuseSharedCwd(cwd, env), cwd).toThrow(/refusing a Claude session/);
    }
  });
  it('takes a dir below a shared one', () => {
    for (const cwd of [root, '/home/someone/repo', '/var/tmp/x/wt', '/srv/repo']) {
      expect(() => refuseSharedCwd(cwd, env), cwd).not.toThrow();
    }
    // A sibling whose name starts with `..` is not above anything.
    expect(() => refuseSharedCwd('/home/someone/..repo', env)).not.toThrow();
  });
  it('compares after symlinks', () => {
    const link = join(root, 'to-tmp');
    symlinkSync('/tmp', link);
    // `/tmp` itself may be a link (macOS: `/private/tmp`): the message names the real dir.
    expect(() => refuseSharedCwd(link, env)).toThrow(`in ${realpathSync('/tmp')}:`);
    const home = join(root, 'home');
    mkdirSync(home);
    const alias = join(root, 'home-link');
    symlinkSync(home, alias);
    expect(() => refuseSharedCwd(home, { HOME: alias })).toThrow(/refusing/);
    expect(() => refuseSharedCwd(join(home, 'repo'), { HOME: alias })).not.toThrow();
  });

  it('compares a HOME or TMPDIR that does not exist after the links above it', () => {
    // As on macOS, where `/home` is `/System/Volumes/Data/home` and `/var` is `/private/var`.
    const data = join(root, 'data', 'home');
    mkdirSync(data, { recursive: true });
    const link = join(root, 'home');
    symlinkSync(data, link);
    const env = { HOME: join(link, 'someone'), TMPDIR: join(link, 'tmp', 'x') };
    for (const cwd of [link, data, root, join(data, 'someone')]) {
      expect(() => refuseSharedCwd(cwd, env), cwd).toThrow(/refusing a Claude session/);
    }
    expect(() => refuseSharedCwd(join(data, 'someone', 'repo'), env)).not.toThrow();
    expect(() => refuseSharedCwd(join(data, 'other'), env)).not.toThrow();
  });
});

describe.runIf(linux)('makeClaudeTmpdir and releaseClaudeTmpdir', () => {
  it('makes a 0700 dir with an owner record, and removes both', () => {
    const { dir, warning } = makeClaudeTmpdir(root);
    expect(warning).toBeUndefined();
    if (!dir) throw new Error('no dir');
    expect(dir).toMatch(/\/tacet-c-[A-Za-z0-9]{6}$/);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(`${dir}.owner`, 'utf8'))).toEqual({
      host: process.pid,
      ns: ns(),
    });
    expect(claudeTmpEnv(dir)).toEqual({ TMPDIR: dir, CLAUDE_CODE_TMPDIR: dir });
    // What the sandbox leaves: read-only dirs and a read-only placeholder.
    const deep = join(dir, `claude-${process.getuid?.()}`, '.claude', 'commands');
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'p'), '');
    chmodSync(join(deep, 'p'), 0o444);
    chmodSync(deep, 0o500);
    releaseClaudeTmpdir(dir);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.owner`)).toBe(false);
  });

  it('makes no dir, and warns, when Claude would fall back to the shared dir', () => {
    const long = join(root, 'x'.repeat(CLAUDE_TMP_BUDGET));
    mkdirSync(long);
    const made = makeClaudeTmpdir(long);
    expect(made.dir).toBeUndefined();
    expect(made.warning).toMatch(/too long/);
  });

  it('makes none off Linux', () => {
    expect(makeClaudeTmpdir(root, 'darwin')).toEqual({});
  });

  it('never follows a symlink inside the dir', () => {
    const { dir } = makeClaudeTmpdir(root);
    if (!dir) throw new Error('no dir');
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'x');
    symlinkSync(outside, join(dir, 'link'));
    releaseClaudeTmpdir(dir);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('x');
  });
});

describe.runIf(linux)('sweepClaudeTmpdirs', () => {
  it('records the residue snapshot it is given (#391)', () => {
    const cwd = join(root, 'cwd');
    mkdirSync(cwd);
    const residue = residueSnapshot(cwd, undefined, 'linux');
    const { dir } = makeClaudeTmpdir(root, 'linux', residue);
    if (!dir) throw new Error('no dir');
    expect(JSON.parse(readFileSync(`${dir}.owner`, 'utf8'))).toEqual({
      host: process.pid,
      ns: ns(),
      residue: JSON.parse(JSON.stringify(residueRecord(residue))),
    });
    releaseClaudeTmpdir(dir);
  });

  it("removes what a dead host's session left in its checkout and above it (#391)", () => {
    const cwd = join(root, 'p', 'cwd');
    const home = join(root, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
    writeFileSync(join(cwd, '.vscode'), 'mine');
    const residue = residueSnapshot(cwd, home, 'linux');
    // What a session that died mid-command leaves.
    const left = [
      join(cwd, '.github'),
      join(cwd, '.mcp.json'),
      join(root, 'p', '.mcp.json'),
      join(home, '.ssh'),
    ];
    for (const f of left) writeFileSync(f, '');
    mkdirSync(join(cwd, '.git'));
    mkdirSync(join(root, 'p', '.claude'));
    const record = residueRecord(residue);
    const live = leftDir('tacet-c-live01', { host: process.pid, ns: ns(), residue: record });
    expect(sweepClaudeTmpdirs(root, home)).toBe(0);
    // Its host runs: the session may too, so nothing of it is touched.
    for (const f of left) expect(existsSync(f), f).toBe(true);
    rmSync(live, { recursive: true });
    rmSync(`${live}.owner`);
    const dead = leftDir('tacet-c-dead01', { host: deadPid(), ns: ns(), residue: record });
    // Read by a sweeper whose sessions run with another HOME, or none: its residue is not
    // trusted, and the dir and its record stay for the adapter whose sessions run with it.
    expect(sweepClaudeTmpdirs(root, join(root, 'p'))).toBe(0);
    expect(sweepClaudeTmpdirs(root, undefined)).toBe(0);
    for (const f of left) expect(existsSync(f), f).toBe(true);
    expect(existsSync(dead)).toBe(true);
    expect(existsSync(`${dead}.owner`)).toBe(true);
    expect(sweepClaudeTmpdirs(root, home)).toBe(1);
    expect(existsSync(dead)).toBe(false);
    for (const f of left) expect(existsSync(f), f).toBe(false);
    expect(existsSync(join(cwd, '.git'))).toBe(false);
    expect(existsSync(join(root, 'p', '.claude'))).toBe(false);
    // The Worker's own, there before: kept.
    expect(readFileSync(join(cwd, '.vscode'), 'utf8')).toBe('mine');
  });

  it('keeps the dir and its record while a sandboxed command still holds an entry (#391)', () => {
    const cwd = join(root, 'p', 'cwd');
    const home = join(root, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
    const residue = residueSnapshot(cwd, home, 'linux');
    writeFileSync(join(cwd, '.github'), '');
    writeFileSync(join(cwd, '.bashrc'), '');
    const record = residueRecord(residue);
    const dir = leftDir('tacet-c-held01', { host: deadPid(), ns: ns(), residue: record });
    // The command Claude Code left still runs: bubblewrap holds `.github` as a mount point.
    const held = (p: string) => p === join(cwd, '.github');
    expect(sweepClaudeTmpdirs(root, home, () => held)).toBe(0);
    expect(existsSync(join(cwd, '.github'))).toBe(true);
    expect(existsSync(join(cwd, '.bashrc'))).toBe(false);
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(`${dir}.owner`)).toBe(true);
    // The command is gone: the next sweep removes the rest, then the dir and its record.
    expect(sweepClaudeTmpdirs(root, home, () => () => false)).toBe(1);
    expect(existsSync(join(cwd, '.github'))).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.owner`)).toBe(false);
  });

  it('keeps the dir of a record without a HOME for a sweeper with one, and the reverse (#391)', () => {
    const cwd = join(root, 'p', 'cwd');
    const home = join(root, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
    const homeless = leftDir('tacet-c-nohome', {
      host: deadPid(),
      ns: ns(),
      residue: residueRecord(residueSnapshot(cwd, undefined, 'linux')),
    });
    const homed = leftDir('tacet-c-homed1', {
      host: deadPid(),
      ns: ns(),
      residue: residueRecord(residueSnapshot(cwd, home, 'linux')),
    });
    expect(sweepClaudeTmpdirs(root, home)).toBe(1);
    expect(existsSync(homeless)).toBe(true);
    expect(existsSync(homed)).toBe(false);
    expect(sweepClaudeTmpdirs(root, undefined)).toBe(1);
    expect(existsSync(homeless)).toBe(false);
  });

  it('reads the mount tables afresh for each record, only when it has something to remove', () => {
    const cwd = join(root, 'p', 'cwd');
    const home = join(root, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
    const record = residueRecord(residueSnapshot(cwd, home, 'linux'));
    leftDir('tacet-c-first1', { host: deadPid(), ns: ns(), residue: record });
    leftDir('tacet-c-secnd2', { host: deadPid(), ns: ns(), residue: record });
    writeFileSync(join(cwd, '.github'), '');
    // The first record's cleanup sees `.github` held; the second's, read later, sees it gone.
    const asked: string[] = [];
    let checks = 0;
    const fresh = () => {
      const n = ++checks;
      return (p: string) => {
        asked.push(`${n}:${p}`);
        return n === 1 && p === join(cwd, '.github');
      };
    };
    expect(sweepClaudeTmpdirs(root, home, fresh)).toBe(1);
    expect(checks).toBe(2);
    expect(asked).toEqual([`1:${join(cwd, '.github')}`, `2:${join(cwd, '.github')}`]);
    expect(existsSync(join(cwd, '.github'))).toBe(false);
  });

  it('still removes the dir of a record whose residue does not read back, for any HOME (#391)', () => {
    const dir = leftDir('tacet-c-badres', {
      host: deadPid(),
      ns: ns(),
      residue: { cwd: root, before: ['src/x'] },
    });
    expect(sweepClaudeTmpdirs(root, root)).toBe(1);
    expect(existsSync(dir)).toBe(false);
  });

  it('retries what a close kept until nothing is held, then removes the dir (#391)', () => {
    const cwd = join(root, 'p', 'cwd');
    const home = join(root, 'home');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(home);
    const residue = residueSnapshot(cwd, home, 'linux');
    const { dir } = makeClaudeTmpdir(root, 'linux', residue);
    if (!dir) throw new Error('no dir');
    writeFileSync(join(cwd, '.github'), '');
    writeFileSync(join(home, '.ssh'), '');
    const holding = () => (p: string) => p === join(cwd, '.github');
    const kept = releaseSessionResidue([{ residue, tmpDir: dir }], holding);
    expect(kept).toEqual([{ residue, tmpDir: dir }]);
    expect(existsSync(join(cwd, '.github'))).toBe(true);
    expect(existsSync(join(home, '.ssh'))).toBe(false);
    expect(existsSync(dir)).toBe(true);
    expect(existsSync(`${dir}.owner`)).toBe(true);
    // Still held at the next try; then the command ends.
    expect(releaseSessionResidue(kept, holding)).toHaveLength(1);
    expect(releaseSessionResidue(kept, () => () => false)).toEqual([]);
    expect(existsSync(join(cwd, '.github'))).toBe(false);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.owner`)).toBe(false);
    // A session without residue (no scrub) or without a dir (none made) is never kept for nothing.
    const other = makeClaudeTmpdir(root, 'linux').dir as string;
    expect(releaseSessionResidue([{ tmpDir: other }, { residue }], holding)).toEqual([]);
    expect(existsSync(other)).toBe(false);
  });

  it("removes a dir whose host is gone, in this namespace, and the dir's record", () => {
    const dir = leftDir('tacet-c-aB3dE9', { host: deadPid(), ns: ns() });
    expect(sweepClaudeTmpdirs(root)).toBe(1);
    expect(existsSync(dir)).toBe(false);
    expect(existsSync(`${dir}.owner`)).toBe(false);
  });

  it('keeps a dir whose host runs', () => {
    const dir = leftDir('tacet-c-aB3dE9', { host: process.pid, ns: ns() });
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a dir from another PID namespace', () => {
    const dir = leftDir('tacet-c-aB3dE9', { host: deadPid(), ns: 'pid:[1]' });
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a dir whose record has no namespace', () => {
    const dir = leftDir('tacet-c-aB3dE9', { host: deadPid(), ns: '' });
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it('trusts no record that is a link, has other links, or is not a file', () => {
    const owner = JSON.stringify({ host: deadPid(), ns: ns() });
    const real = join(root, 'real-record');
    writeFileSync(real, owner);
    const linked = leftDir('tacet-c-llllll');
    symlinkSync(real, `${linked}.owner`);
    const hard = leftDir('tacet-c-hhhhhh');
    spawnSync('ln', [real, `${hard}.owner`]);
    const dirRecord = leftDir('tacet-c-dddddd');
    mkdirSync(`${dirRecord}.owner`);
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    for (const p of [linked, hard, dirRecord]) expect(existsSync(p)).toBe(true);
  });

  it.runIf(root0)("trusts no record of another user's", () => {
    const dir = leftDir('tacet-c-oooooo', { host: deadPid(), ns: ns() });
    chownSync(`${dir}.owner`, 4242, 4242);
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it('keeps a dir with no record, or an unreadable one, however old', () => {
    const none = leftDir('tacet-c-aaaaaa');
    const bad = leftDir('tacet-c-bbbbbb');
    writeFileSync(`${bad}.owner`, 'not json');
    const old = new Date(Date.now() - 365 * 24 * 3600 * 1000);
    spawnSync('touch', ['-d', old.toISOString(), none, bad]);
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    expect(existsSync(none)).toBe(true);
    expect(existsSync(bad)).toBe(true);
  });

  it("keeps what is not Tacet's: another name, or not a dir", () => {
    const owner = { host: deadPid(), ns: ns() };
    const other = leftDir('tacet-cx-aaaaaa', owner);
    const longer = leftDir('tacet-c-aaaaaaa', owner);
    const review = leftDir('tacet-review-aaaaaa', owner);
    const file = join(root, 'tacet-c-cccccc');
    writeFileSync(file, 'x');
    writeFileSync(`${file}.owner`, JSON.stringify(owner));
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    for (const p of [other, longer, review, file]) expect(existsSync(p)).toBe(true);
  });

  it('never follows or removes a symlink, even with a dead owner', () => {
    const target = join(root, 'target');
    mkdirSync(target);
    writeFileSync(join(target, 'keep'), 'x');
    const link = join(root, 'tacet-c-dddddd');
    symlinkSync(target, link);
    writeFileSync(`${link}.owner`, JSON.stringify({ host: deadPid(), ns: ns() }));
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    expect(readlinkSync(link)).toBe(target);
    expect(readFileSync(join(target, 'keep'), 'utf8')).toBe('x');
  });

  it('never follows a symlink inside a dir it removes', () => {
    const outside = join(root, 'outside');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep'), 'x');
    const dir = leftDir('tacet-c-eeeeee', { host: deadPid(), ns: ns() });
    symlinkSync(outside, join(dir, 'link'));
    expect(sweepClaudeTmpdirs(root)).toBe(1);
    expect(readFileSync(join(outside, 'keep'), 'utf8')).toBe('x');
  });

  it.runIf(root0)("keeps another user's dir, even with a dead owner", () => {
    const dir = leftDir('tacet-c-ffffff', { host: deadPid(), ns: ns() });
    chownSync(dir, 4242, 4242);
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    expect(existsSync(dir)).toBe(true);
  });

  it('removes a record whose dir is gone, and only that', () => {
    const owner = JSON.stringify({ host: process.pid, ns: ns() });
    writeFileSync(join(root, 'tacet-c-gggggg.owner'), owner);
    writeFileSync(join(root, 'tacet-c-gggggg.owner.123'), owner);
    leftDir('tacet-c-hhhhhh', { host: process.pid, ns: ns() });
    expect(sweepClaudeTmpdirs(root)).toBe(0);
    expect(existsSync(join(root, 'tacet-c-gggggg.owner'))).toBe(false);
    expect(existsSync(join(root, 'tacet-c-gggggg.owner.123'))).toBe(true);
    expect(existsSync(join(root, 'tacet-c-hhhhhh.owner'))).toBe(true);
  });

  it('returns 0 for a root that is not there', () => {
    expect(sweepClaudeTmpdirs(join(root, 'none'))).toBe(0);
  });
});
