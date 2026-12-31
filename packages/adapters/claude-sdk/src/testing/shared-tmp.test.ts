import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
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
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-424-')));
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('holds what the sandbox denies in each ancestor, parents first, but .cc-writes', () => {
    expect(HELD_ANCESTOR_ENTRIES).toEqual([
      '.mcp.json',
      '.claude',
      ...ANCESTOR_PLACEHOLDERS.filter((p) => p.startsWith('.claude/') && p !== '.claude/.cc-writes')
        .slice()
        .reverse(),
    ]);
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
    const held = holdAncestorEntries([empty, some], 'linux');
    for (const dir of [empty, some]) {
      expect(lstatSync(join(dir, '.claude')).isDirectory()).toBe(true);
      for (const p of HELD_ANCESTOR_ENTRIES.filter((p) => p !== '.claude')) {
        const st = lstatSync(join(dir, p));
        if (dir === some && p === '.claude/settings.json') continue;
        expect(st.isFile() && st.size === 0, p).toBe(true);
        expect(st.mode & 0o777, p).toBe(0o444);
      }
    }
    expect(held.created).toHaveLength(2 * HELD_ANCESTOR_ENTRIES.length - 2);
    expect(held.created).not.toContain(join(some, '.claude'));
    expect(held.created).not.toContain(join(some, '.claude', 'settings.json'));
    // One a live process mounts stays, and so does one written meanwhile.
    writeFileSync(join(empty, '.claude', 'skills'), 'x');
    const mounted = (p: string) => p === join(empty, '.mcp.json');
    const removed = held.release(mounted);
    const kept = ['.mcp.json', '.claude', '.claude/skills'].map((p) => join(empty, p));
    expect(removed.sort()).toEqual(held.created.filter((p) => !kept.includes(p)).sort());
    expect(readdirSync(empty).sort()).toEqual(['.claude', '.mcp.json']);
    expect(readdirSync(join(empty, '.claude'))).toEqual(['skills']);
    expect(readdirSync(some)).toEqual(['.claude']);
    expect(readdirSync(join(some, '.claude'))).toEqual(['settings.json']);
  });

  it('makes nothing in a .claude that is a link, a dir that is one, or off Linux', () => {
    const elsewhere = join(root, 'elsewhere');
    const linked = join(root, 'linked');
    mkdirSync(elsewhere);
    mkdirSync(linked);
    symlinkSync(elsewhere, join(linked, '.claude'));
    symlinkSync(elsewhere, join(root, 'dirlink'));
    const held = holdAncestorEntries([linked, join(root, 'dirlink')], 'linux');
    expect(held.created).toEqual([join(linked, '.mcp.json')]);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(held.release(none)).toEqual([join(linked, '.mcp.json')]);
    const off = holdAncestorEntries([elsewhere], 'darwin');
    expect(off.created).toEqual([]);
    expect(readdirSync(elsewhere)).toEqual([]);
    expect(off.release(none)).toEqual([]);
  });
});
