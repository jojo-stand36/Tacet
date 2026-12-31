import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ANCESTOR_PLACEHOLDERS } from '../placeholders.js';
import { HELD_ANCESTOR_ENTRIES, holdAncestorEntries, sharedTempDirs } from './shared-tmp.js';

const none = () => false;

describe('the shared temp dir entries held for a test run (#424)', () => {
  let root: string;
  let holders: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-424-')));
    holders = join(root, 'holders');
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('holds what the sandbox denies in each ancestor, parents first, but .cc-writes', () => {
    const children = ANCESTOR_PLACEHOLDERS.filter(
      (p) => p.startsWith('.claude/') && p !== '.claude/.cc-writes',
    );
    expect(HELD_ANCESTOR_ENTRIES).toEqual(['.mcp.json', '.claude', ...children.reverse()]);
  });

  it('lists the temp dir and the dirs above it, short of / and of HOME', () => {
    const tmp = join(root, 'a', 'b');
    mkdirSync(tmp, { recursive: true });
    mkdirSync(join(root, 'h'));
    const dirs = sharedTempDirs(tmp, join(root, 'h'));
    expect(dirs.slice(0, 3)).toEqual([tmp, join(root, 'a'), root]);
    expect(dirs).not.toContain('/');
    // A temp dir under HOME: HOME and what is above it are the developer's own.
    expect(sharedTempDirs(tmp, join(root, 'a'))).toEqual([tmp]);
    expect(sharedTempDirs(tmp, tmp)).toEqual([]);
    // By real path.
    symlinkSync(tmp, join(root, 'link'));
    expect(sharedTempDirs(join(root, 'link'), join(root, 'a'))).toEqual([tmp]);
    expect(sharedTempDirs(join(root, 'gone'), join(root, 'h'))).toEqual([]);
  });

  it('makes the missing entries as bubblewrap leaves them, and removes only those', () => {
    const empty = join(root, 'empty');
    const some = join(root, 'some');
    mkdirSync(empty);
    mkdirSync(join(some, '.claude'), { recursive: true });
    writeFileSync(join(some, '.claude', 'settings.json'), '{}\n');
    const held = holdAncestorEntries([empty, some], { platform: 'linux', holders });
    for (const dir of [empty, some]) {
      expect(lstatSync(join(dir, '.claude')).isDirectory()).toBe(true);
      for (const p of HELD_ANCESTOR_ENTRIES.filter((p) => p !== '.claude')) {
        if (dir === some && p === '.claude/settings.json') continue;
        const st = lstatSync(join(dir, p));
        expect(st.isFile() && st.size === 0, p).toBe(true);
        expect(st.mode & 0o777, p).toBe(0o444);
      }
    }
    expect(held.created).toHaveLength(2 * HELD_ANCESTOR_ENTRIES.length - 2);
    expect(held.created).not.toContain(join(some, '.claude'));
    expect(held.created).not.toContain(join(some, '.claude', 'settings.json'));
    // One a live process mounts stays, and so does one written meanwhile.
    unlinkSync(join(empty, '.claude', 'skills'));
    writeFileSync(join(empty, '.claude', 'skills'), 'x');
    const mounted = (p: string) => p === join(empty, '.mcp.json');
    const removed = held.release(mounted);
    const kept = ['.mcp.json', '.claude', '.claude/skills'].map((p) => join(empty, p));
    expect(removed.sort()).toEqual(held.created.filter((p) => !kept.includes(p)).sort());
    expect(readdirSync(empty).sort()).toEqual(['.claude', '.mcp.json']);
    expect(readdirSync(join(empty, '.claude'))).toEqual(['skills']);
    expect(readdirSync(some)).toEqual(['.claude']);
    expect(readdirSync(join(some, '.claude'))).toEqual(['settings.json']);
    // The mounted one stays named for the next run's end; the one written is not ours any more.
    const records = readdirSync(holders);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatch(new RegExp(`^${process.pid}-[0-9a-f]+\\.json$`));
    expect(readFileSync(join(holders, records[0] as string), 'utf8')).toContain(
      JSON.stringify([join(empty, '.mcp.json')]),
    );
  });

  it('leaves the entries to the last run out, and removes a dead run’s', () => {
    const dir = join(root, 'shared');
    mkdirSync(dir);
    const live = new Set(['1 s', '2 s', '3 s', '4 new']);
    const alive = (pid: number, start: string) => live.has(`${pid} ${start}`);
    const run = (pid: number, start = 's') =>
      holdAncestorEntries([dir], { platform: 'linux', holders, pid, start, alive });
    const a = run(1);
    const b = run(2);
    expect(a.created).toHaveLength(HELD_ANCESTOR_ENTRIES.length);
    // B found them there and made none.
    expect(b.created).toEqual([]);
    // A ends first: B still holds them.
    expect(a.release(none)).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(['.claude', '.mcp.json']);
    // C starts, then dies without ending; B's end removes what A made.
    run(3);
    live.delete('3 s');
    expect(b.release(none).sort()).toEqual([...a.created].sort());
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(holders)).toBe(false);
    // A run that died holding: a later run's end removes what it made, also when the later run
    // got the dead one's pid (told apart by start time).
    const dead = run(4, 'old');
    const reused = run(4, 'new');
    expect(reused.created).toEqual([]);
    expect(reused.release(none).sort()).toEqual([...dead.created].sort());
    expect(readdirSync(dir)).toEqual([]);
  });

  it('names what it could not remove for the next run’s end', () => {
    const dir = join(root, 'shared');
    mkdirSync(dir);
    const a = holdAncestorEntries([dir], { platform: 'linux', holders, pid: 1, start: 's' });
    const mcp = join(dir, '.mcp.json');
    expect(a.release((p) => p === mcp)).not.toContain(mcp);
    expect(readdirSync(dir)).toEqual(['.mcp.json']);
    expect(readdirSync(holders)).toEqual([expect.stringMatching(/^1-[0-9a-f]+\.json$/)]);
    // The next run finds it there, makes it not, and still removes it at its end.
    const b = holdAncestorEntries([dir], { platform: 'linux', holders, pid: 2, start: 's' });
    expect(b.created.filter((p) => p === mcp)).toEqual([]);
    expect(b.release(none)).toContain(mcp);
    expect(readdirSync(dir)).toEqual([]);
    expect(existsSync(holders)).toBe(false);
  });

  // Start times come from `/proc`, which only Linux has (elsewhere a pid that runs counts alive).
  it.runIf(process.platform === 'linux')(
    'takes a record whose pid now runs a process started at another time for a dead run’s',
    () => {
      const dir = join(root, 'shared');
      mkdirSync(dir);
      // This very process, with a start time it never had: by the default check, not that run.
      const gone = holdAncestorEntries([dir], {
        platform: 'linux',
        holders,
        pid: process.pid,
        start: 'never',
      });
      const later = holdAncestorEntries([dir], { platform: 'linux', holders, pid: 1, start: 's' });
      expect(later.release(none).sort()).toEqual([...gone.created].sort());
      expect(readdirSync(dir)).toEqual([]);
    },
  );

  it('counts a record of the first cut (no start time) by its pid alone', () => {
    const dir = join(root, 'shared');
    mkdirSync(dir);
    const later = holdAncestorEntries([dir], { platform: 'linux', holders, pid: 1, start: 's' });
    const old = { pid: process.pid, holding: true, created: [] };
    writeFileSync(join(holders, `${process.pid}.json`), JSON.stringify(old));
    // This process runs, so that run still holds: the entries stay.
    expect(later.release(none)).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(['.claude', '.mcp.json']);
  });

  it('makes nothing in a .claude or a holders dir that is a link, or off Linux', () => {
    const elsewhere = join(root, 'elsewhere');
    const linked = join(root, 'linked');
    mkdirSync(elsewhere);
    mkdirSync(linked);
    symlinkSync(elsewhere, join(linked, '.claude'));
    symlinkSync(elsewhere, join(root, 'dirlink'));
    const held = holdAncestorEntries([linked, join(root, 'dirlink')], {
      platform: 'linux',
      holders,
    });
    expect(held.created).toEqual([join(linked, '.mcp.json')]);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(held.release(none)).toEqual([join(linked, '.mcp.json')]);
    symlinkSync(elsewhere, holders);
    const viaLink = holdAncestorEntries([linked], { platform: 'linux', holders });
    expect(viaLink.created).toEqual([]);
    expect(readdirSync(linked)).toEqual(['.claude']);
    rmSync(holders);
    const off = holdAncestorEntries([linked], { platform: 'darwin', holders });
    expect(off.created).toEqual([]);
    expect(readdirSync(linked)).toEqual(['.claude']);
    expect(off.release(none)).toEqual([]);
    expect(readdirSync(elsewhere)).toEqual([]);
  });
});
