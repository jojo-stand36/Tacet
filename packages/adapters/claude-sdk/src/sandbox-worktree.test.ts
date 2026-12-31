import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join, sep } from 'node:path';
import { EventTap } from '@tacet/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeSdkAdapter } from './adapter.js';
import {
  ANCESTOR_PLACEHOLDERS,
  liveMountCheck,
  placeholderSnapshot,
  removeSandboxResidue,
  residueSnapshot,
  SANDBOX_MOUNT_POINTS,
  type SandboxResidue,
} from './placeholders.js';
import { sweepClaudeTmpdirs } from './private-tmp.js';
import { type MockMessagesApi, startMockMessagesApi } from './testing/mock-messages-api.js';
import { openCheckBlocker } from './testing/open-check-host.js';
import { HELD_ANCESTOR_ENTRIES, holdAncestorEntries } from './testing/shared-tmp.js';

const onPath = (name: string) =>
  (process.env.PATH ?? '').split(delimiter).some((d) => {
    try {
      accessSync(join(d, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
const sandbox = process.platform === 'darwin' || (onPath('bwrap') && onPath('socat'));

/** Every entry under `dir`, never through a link: its kind, size and mode. */
function tree(dir: string, out = new Map<string, string>(), base = dir): Map<string, string> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names) {
    const p = join(dir, n);
    const st = lstatSync(p);
    const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : `file ${st.size}`;
    out.set(p.slice(base.length + 1), `${kind} ${(st.mode & 0o777).toString(8)}`);
    if (st.isDirectory()) tree(p, out, base);
  }
  return out;
}

/** The pids, on Linux, of processes whose working directory is `dir` or below it. */
function processesIn(dir: string): { pid: number; pgrp: number; exe: string }[] {
  const out: { pid: number; pgrp: number; exe: string }[] = [];
  for (const n of readdirSync('/proc')) {
    if (!/^\d+$/.test(n) || Number(n) === process.pid) continue;
    try {
      const cwd = readlinkSync(`/proc/${n}/cwd`);
      if (cwd !== dir && !cwd.startsWith(`${dir}${sep}`)) continue;
      const stat = readFileSync(`/proc/${n}/stat`, 'utf8');
      const pgrp = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]);
      let exe = '';
      try {
        exe = readlinkSync(`/proc/${n}/exe`);
      } catch {
        // Gone, or not ours to read.
      }
      out.push({ pid: Number(n), pgrp, exe });
    } catch {
      // Gone meanwhile.
    }
  }
  return out;
}

const until = async (ok: () => boolean, ms: number, what: string): Promise<void> => {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

/**
 * #150: what Claude Code's sandbox (on with the scrub) does to a Worker's checkout. Real Claude
 * Code against the mock Messages API; runs where the sandbox can run (macOS; Linux with bubblewrap
 * and socat, as on CI). Records what a command sees and may write, and what is left afterwards.
 */
describe.runIf(sandbox || Boolean(process.env.CI))('Claude sandbox and the Worker checkout', () => {
  let api: MockMessagesApi;
  let root: string;
  beforeAll(async () => {
    api = await startMockMessagesApi();
    root = mkdtempSync(join(tmpdir(), 'tacet-claude-sandbox-'));
  });
  afterAll(async () => {
    await api?.close();
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('keeps existing files, and reports what it adds', { timeout: 120_000 }, async () => {
    const home = join(root, 'home');
    const cwd = join(root, 'wt');
    mkdirSync(home);
    mkdirSync(cwd);
    writeFileSync(join(cwd, '.env'), 'EXISTING=1\n');
    writeFileSync(join(cwd, 'package.json'), '{"name":"x"}\n');
    writeFileSync(join(cwd, 'src.txt'), 'source\n');
    // Existing directories the sandbox also masks when absent: are they hidden when they exist?
    mkdirSync(join(cwd, 'scripts'));
    writeFileSync(join(cwd, 'scripts', 'run.sh'), 'echo scripts-visible\n');
    mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(cwd, '.github', 'workflows', 'ci.yml'), 'name: github-visible\n');
    const adapter = new ClaudeSdkAdapter({
      authRoute: 'api_key',
      baseEnv: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: 'sk-ant-sandbox-placeholder-0000000000000',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
      mcpConfigDir: join(root, 'run'),
      sdkOptions: { settingSources: [] },
    });
    const probe = [
      'cat .env package.json',
      'cat scripts/run.sh; echo "read scripts: $?"',
      'cat .github/workflows/ci.yml; echo "read .github: $?"',
      'echo more >> scripts/run.sh; echo "append scripts: $?"',
      'echo appended >> package.json; echo "append package.json: $?"',
      'echo NEW=1 > .npmrc; echo "write .npmrc: $?"',
      'mkdir -p node_modules/x && echo ok > node_modules/x/f; echo "write node_modules: $?"',
      'echo more >> src.txt; echo "append src.txt: $?"',
      'ls -la',
    ].join('; ');
    const h = await adapter.start({ cwd });
    let seen = '';
    try {
      const tap = new EventTap(adapter.events(h));
      const from = api.requests.length;
      await adapter.send(h, { text: `RUN_CMD ${probe}` });
      const req = await tap.waitFor((e) => e.t === 'approval.request', 60_000);
      if (req.event.t !== 'approval.request') throw new Error('no approval');
      await adapter.respond(h, req.event.id, { kind: 'allow_once', persist: false });
      await tap.waitFor((e) => e.t === 'status' && e.state === 'idle', 60_000, req.index + 1);
      seen = api.requests.slice(from).find((r) => r.toolOutput)?.toolOutput ?? '(no output)';
    } finally {
      await adapter.close(h);
    }
    const after = readdirSync(cwd)
      .sort()
      .map((n) => {
        const st = lstatSync(join(cwd, n));
        const kind = st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
        return `${n} ${kind} ${st.isFile() ? st.size : ''}`.trim();
      });
    console.log(
      `#150 sandbox on ${process.platform}\n--- the command saw:\n${seen}\n--- left in the checkout:\n${after.join('\n')}\n--- .env: ${JSON.stringify(readFileSync(join(cwd, '.env'), 'utf8'))}\n--- package.json: ${JSON.stringify(readFileSync(join(cwd, 'package.json'), 'utf8'))}`,
    );
    // Existing files are never replaced by the sandbox, nor hidden from the Worker's commands.
    expect(seen).toContain('scripts-visible');
    expect(seen).toContain('github-visible');
    expect(readFileSync(join(cwd, '.env'), 'utf8')).toBe('EXISTING=1\n');
    expect(readFileSync(join(cwd, 'package.json'), 'utf8')).toMatch(/^\{"name":"x"\}\n/);
  });

  it('keeps its temp files in a dir of its own, gone after close (#326)', {
    timeout: 120_000,
  }, async () => {
    const home = join(root, 'home-326');
    const cwd = join(root, 'wt-326');
    mkdirSync(home);
    mkdirSync(cwd);
    // Short enough for `<dir>/tacet-c-XXXXXX/claude-<uid>` to fit Claude's budget.
    const short = realpathSync(mkdtempSync(join(tmpdir(), 't-')));
    const adapter = new ClaudeSdkAdapter({
      authRoute: 'api_key',
      baseEnv: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: 'sk-ant-sandbox-placeholder-0000000000000',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
      mcpConfigDir: join(root, 'run-326'),
      sdkOptions: { settingSources: [] },
      tmpRoot: short,
    });
    try {
      const h = await adapter.start({ cwd });
      // Made on Linux only (#326: macOS unverified).
      // Not its record, nor its toolchain caches' env file (#399).
      const own = readdirSync(short).filter((n) => !n.endsWith('.owner') && !n.endsWith('.env'));
      expect(own).toHaveLength(process.platform === 'linux' ? 1 : 0);
      const priv = join(short, own[0] ?? '');
      let seen = '';
      try {
        const tap = new EventTap(adapter.events(h));
        const from = api.requests.length;
        await adapter.send(h, {
          text: 'RUN_CMD echo "tmp=$TMPDIR"; echo x > "$TMPDIR/probe-326"; echo "wrote: $?"',
        });
        const req = await tap.waitFor((e) => e.t === 'approval.request', 60_000);
        if (req.event.t !== 'approval.request') throw new Error('no approval');
        await adapter.respond(h, req.event.id, { kind: 'allow_once', persist: false });
        await tap.waitFor((e) => e.t === 'status' && e.state === 'idle', 60_000, req.index + 1);
        seen = api.requests.slice(from).find((r) => r.toolOutput)?.toolOutput ?? '(no output)';
        console.log(`#326 sandbox temp dir on ${process.platform}\n${seen}`);
        if (process.platform === 'linux') {
          // The command's temp dir is the session's own, and writable.
          expect(seen).toContain(`tmp=${priv}/claude-`);
          expect(seen).toContain('wrote: 0');
        }
      } finally {
        await adapter.close(h);
      }
      // Nothing of it is left: no dir, no owner record.
      expect(readdirSync(short)).toEqual([]);
    } finally {
      rmSync(short, { recursive: true, force: true });
    }
  });

  it('leaves no .git in a cwd that had none (#358)', { timeout: 120_000 }, async () => {
    // Claude Code 2.1.319 under the scrub write-denies `<original cwd>/.git/hooks` and the like
    // whether or not `.git` exists, so on Linux bubblewrap makes an empty `.git` there while each
    // command runs and removes it after (capability matrix, "Sandbox temp dir and placeholders").
    const base = join(root, 'plain-358');
    const home = join(base, 'home');
    const cwd = join(base, 'p', 'cwd');
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const short = realpathSync(mkdtempSync(join(tmpdir(), 't-')));
    const gitEntries = (dir: string): string[] =>
      readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((p) =>
        p.split('/').includes('.git'),
      );
    const adapter = new ClaudeSdkAdapter({
      authRoute: 'api_key',
      baseEnv: {
        PATH: process.env.PATH,
        HOME: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        ANTHROPIC_BASE_URL: api.url,
        ANTHROPIC_API_KEY: 'sk-ant-sandbox-placeholder-0000000000000',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
      mcpConfigDir: join(base, 'run'),
      sdkOptions: { settingSources: [] },
      tmpRoot: short,
    });
    try {
      const h = await adapter.start({ cwd });
      let seen = '';
      let leftWhileOpen: string[] = [];
      try {
        const tap = new EventTap(adapter.events(h));
        const from = api.requests.length;
        await adapter.send(h, {
          text: 'RUN_CMD echo hi > f; test -d .git && echo "command sees .git"; echo done',
        });
        const req = await tap.waitFor((e) => e.t === 'approval.request', 60_000);
        if (req.event.t !== 'approval.request') throw new Error('no approval');
        await adapter.respond(h, req.event.id, { kind: 'allow_once', persist: false });
        await tap.waitFor((e) => e.t === 'status' && e.state === 'idle', 60_000, req.index + 1);
        seen = api.requests.slice(from).find((r) => r.toolOutput)?.toolOutput ?? '(no output)';
        // After the command, with the session still open.
        leftWhileOpen = [...gitEntries(base), ...gitEntries(short)];
      } finally {
        await adapter.close(h);
      }
      const left = [...gitEntries(base), ...gitEntries(short)];
      console.log(`#358 .git in a plain cwd on ${process.platform}\n${seen}\nleft: ${left}`);
      expect(seen).toContain('done');
      if (process.platform === 'linux') {
        // Nothing named `.git` in the cwd, above it (up to the test's own dir), in HOME or in
        // the temp dir, after the command or after close (macOS: not checked).
        // The command itself sees the empty `.git` bubblewrap mounts, so a pin that drops the
        // mechanism fails here and the matrix row gets re-checked.
        expect(seen).toContain('command sees .git');
        expect(leftWhileOpen).toEqual([]);
        expect(left).toEqual([]);
      }
    } finally {
      rmSync(short, { recursive: true, force: true });
    }
  });

  /**
   * #424: what the sandbox write-denies in an ancestor of the cwd (`.claude/*`, `.mcp.json`) and
   * finds there already, a session only binds: it neither makes nor deletes it, so a session in
   * another process can't lose it as it mounts it. Why a test run holds these in the temp dir all
   * test sessions share (`holdAncestorEntries`). Linux only: the mount points are bubblewrap's.
   */
  it.runIf(process.platform === 'linux')(
    'binds the denied entries an ancestor already has, and never deletes them (#424)',
    { timeout: 120_000 },
    async () => {
      const base = join(realpathSync(root), 'held-424');
      const shared = join(base, 'shared');
      const home = join(base, 'home');
      const cwd = join(shared, 'cwd');
      mkdirSync(home, { recursive: true });
      mkdirSync(cwd, { recursive: true });
      const short = realpathSync(mkdtempSync(join(tmpdir(), 't-')));
      const held = holdAncestorEntries([shared]);
      // Each entry's inode and change time: an entry deleted and made again differs.
      const ids = () =>
        held.created.map((p) => {
          const st = lstatSync(p);
          return `${p} ${st.ino} ${st.ctimeMs}`;
        });
      const at = ids();
      const adapter = new ClaudeSdkAdapter({
        authRoute: 'api_key',
        baseEnv: {
          PATH: process.env.PATH,
          HOME: home,
          ANTHROPIC_BASE_URL: api.url,
          ANTHROPIC_API_KEY: 'sk-ant-sandbox-placeholder-0000000000000',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
        },
        stateDir: join(base, 'state'),
        mcpConfigDir: join(base, 'run'),
        sdkOptions: { settingSources: [] },
        tmpRoot: short,
      });
      try {
        expect(held.created).toHaveLength(HELD_ANCESTOR_ENTRIES.length);
        const h = await adapter.start({ cwd });
        try {
          const tap = new EventTap(adapter.events(h));
          await adapter.send(h, { text: 'RUN_CMD touch mark' });
          const req = await tap.waitFor((e) => e.t === 'approval.request', 60_000);
          if (req.event.t !== 'approval.request') throw new Error('no approval');
          await adapter.respond(h, req.event.id, { kind: 'allow_once', persist: false });
          await tap.waitFor((e) => e.t === 'status' && e.state === 'idle', 60_000, req.index + 1);
          expect(existsSync(join(cwd, 'mark'))).toBe(true);
          // After the command, the session still open: the same entries.
          expect(ids()).toEqual(at);
        } finally {
          await adapter.close(h);
        }
        // Tacet's own cleanup keeps what was there before the session.
        expect(ids()).toEqual(at);
        expect(held.release().sort()).toEqual([...held.created].sort());
        expect(readdirSync(shared)).toEqual(['cwd']);
      } finally {
        held.release();
        rmSync(short, { recursive: true, force: true });
      }
    },
  );

  /**
   * #391: Claude Code that dies while a sandboxed command runs leaves bubblewrap's mount points
   * (seen live on 2.1.319: a dozen 0444 entries in the checkout, `.claude/` and `.mcp.json` above
   * it, an empty `.git` in a plain cwd). The command it ran keeps running, and bubblewrap still
   * holds them as mount points: the adapter's close keeps them, and the private temp dir with its
   * record, so its protection stays; once the command is gone the sweep removes them by the #263
   * rule. Linux only: the mount points are bubblewrap's. In a linked worktree it also leaves an
   * empty 0444 `config.lock` in the main repo's `.git`, which makes `git config` writes there fail
   * until the sweep removes it (#395).
   */
  for (const kind of ['linked worktree', 'plain cwd'] as const) {
    it.runIf(process.platform === 'linux')(
      `leaves no mount points when Claude Code dies mid-command, in a ${kind} (#391)`,
      { timeout: 120_000 },
      async () => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), 'tacet-391-')));
        const short = realpathSync(mkdtempSync(join(tmpdir(), 't-')));
        const home = join(base, 'home');
        mkdirSync(home);
        let cwd: string;
        const repo = join(base, 'repo');
        const lock = join(repo, '.git', 'config.lock');
        if (kind === 'linked worktree') {
          mkdirSync(repo);
          const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
          const git = (...a: string[]) => execFileSync('git', a, { cwd: repo, env, stdio: 'pipe' });
          git('init', '-q', '-b', 'main');
          writeFileSync(join(repo, 'a.txt'), 'a\n');
          git('add', 'a.txt');
          git('-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'x');
          cwd = join(base, 'wts', 'wt');
          git('worktree', 'add', '-q', cwd);
        } else {
          cwd = join(base, 'p', 'cwd');
          mkdirSync(cwd, { recursive: true });
        }
        // Above the test's own dir: the shared temp dir, which may hold some already.
        const above = placeholderSnapshot(dirname(base), ANCESTOR_PLACEHOLDERS);
        const newAbove = () =>
          ANCESTOR_PLACEHOLDERS.filter((p) => !above.has(p) && existsSync(join(dirname(base), p)));
        // What the run may leave there, removed in `finally` if it fails halfway.
        const shared: SandboxResidue = residueSnapshot(cwd, home, 'linux');
        const before = tree(base);
        const adapter = new ClaudeSdkAdapter({
          authRoute: 'api_key',
          baseEnv: {
            PATH: process.env.PATH,
            HOME: home,
            ANTHROPIC_BASE_URL: api.url,
            ANTHROPIC_API_KEY: 'sk-ant-sandbox-placeholder-0000000000000',
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_AUTOUPDATER: '1',
          },
          stateDir: join(base, 'state'),
          mcpConfigDir: join(base, 'run'),
          sdkOptions: { settingSources: [] },
          tmpRoot: short,
        });
        let h: Awaited<ReturnType<typeof adapter.start>> | undefined;
        try {
          h = await adapter.start({ cwd });
          const tap = new EventTap(adapter.events(h));
          await adapter.send(h, { text: 'RUN_CMD touch started-mark; sleep 300' });
          const req = await tap.waitFor((e) => e.t === 'approval.request', 60_000);
          if (req.event.t !== 'approval.request') throw new Error('no approval');
          await adapter.respond(h, req.event.id, { kind: 'allow_once', persist: false });
          // The command runs, under bubblewrap: its mount points are on the host.
          await until(() => existsSync(join(cwd, 'started-mark')), 60_000, 'the command');
          const mounted = kind === 'plain cwd' ? '.git' : '.vscode';
          await until(() => existsSync(join(cwd, mounted)), 10_000, `the ${mounted} mount point`);
          // Claude Code dies: SIGKILL of its process group, the command left running.
          const claude = processesIn(cwd).filter(
            (p) => p.pgrp === p.pid && basename(p.exe) === 'claude',
          );
          expect(claude).toHaveLength(1);
          const pid = claude[0]?.pid ?? 0;
          process.kill(-pid, 'SIGKILL');
          await until(() => !existsSync(`/proc/${pid}`), 10_000, 'Claude Code to exit');
          const killed = [...tree(base).keys()].filter((p) => !before.has(p));
          // What it left: mount points the cleanup must know (a pin that drops them fails here
          // and the matrix row gets re-checked).
          const inCwd = (p: string) => join(base, p).startsWith(`${cwd}${sep}`);
          const leftInCwd = killed.filter(inCwd).map((p) => join(base, p).slice(cwd.length + 1));
          expect(leftInCwd).toEqual(expect.arrayContaining([...SANDBOX_MOUNT_POINTS]));
          if (kind === 'plain cwd') expect(leftInCwd).toContain('.git');
          // The main repo's `config.lock`, empty and read-only, held while the command runs (#395).
          if (kind === 'linked worktree') {
            expect(tree(base).get(join('repo', '.git', 'config.lock'))).toBe('file 0 444');
            expect(liveMountCheck()(lock)).toBe(true);
          }
          /** Every `*.lock` under the main repo's `.git`, at any depth. */
          const gitLocks = () =>
            [...tree(base).keys()].filter(
              (p) => p.startsWith(`repo${sep}.git${sep}`) && p.endsWith('.lock'),
            );
          console.log(`#395 ${kind}: locks in the main .git after the kill: ${gitLocks()}`);
          // The command still runs, under bubblewrap: its mount points are live.
          const held = processesIn(base);
          expect(held.length).toBeGreaterThan(0);
          expect(liveMountCheck()(join(cwd, mounted))).toBe(true);
          await adapter.close(h);
          h = undefined;
          // Close keeps what the command holds, and the private dir and its record for the sweep.
          for (const p of SANDBOX_MOUNT_POINTS) expect(existsSync(join(cwd, p)), p).toBe(true);
          if (kind === 'linked worktree') expect(existsSync(lock)).toBe(true);
          const kept = readdirSync(short);
          // The dir, its record and its toolchain caches' env file (#399).
          expect(kept).toHaveLength(3);
          // The command ends; the host is taken for gone, so the next sweep removes the rest.
          for (const p of held) {
            try {
              process.kill(p.pid, 'SIGKILL');
            } catch {
              // Gone.
            }
          }
          await until(() => processesIn(base).length === 0, 10_000, 'the command to end');
          await until(() => !liveMountCheck()(join(cwd, mounted)), 10_000, 'its mount points');
          const record = join(short, kept.find((n) => n.endsWith('.owner')) ?? '');
          const owner = JSON.parse(readFileSync(record, 'utf8')) as { host: number };
          // A pid that is certainly gone: a child that ran and was reaped.
          owner.host = spawnSync(process.execPath, ['-e', '']).pid as number;
          writeFileSync(record, JSON.stringify(owner));
          // A host whose open-file check counts every such lock as open keeps it (and says why;
          // never in CI on Linux, where `openCheckBlocker` throws).
          const blocked = openCheckBlocker();
          expect(sweepClaudeTmpdirs(short, home)).toBe(1);
          expect(readdirSync(short)).toEqual([]);
          // The accepted `.git` entries are filtered out below, so check the locks here: none is
          // left anywhere in the main `.git` (#395).
          if (blocked !== undefined && kind === 'linked worktree') {
            console.error(`#395 the lock stays on this host: ${blocked}`);
            expect(gitLocks()).toEqual([join('repo', '.git', 'config.lock')]);
            rmSync(lock);
          }
          expect(gitLocks()).toEqual([]);
          if (kind === 'linked worktree' && blocked === undefined) {
            // The sweep removed the lock, so `git config` writes to the main repo work again.
            expect(existsSync(lock)).toBe(false);
            execFileSync('git', ['-C', repo, 'config', 'tacet.test', '1'], {
              env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' },
              stdio: 'pipe',
            });
          }
          const changed = [...tree(base)]
            .filter(([p, v]) => before.get(p) !== v)
            .map(([p]) => p)
            .filter(
              (p) =>
                // Tacet's own dirs, and the command's own file.
                !/^(state|run)(\/|$)/.test(p) &&
                join(base, p) !== join(cwd, 'started-mark') &&
                // The main repo's `.git` entries every session leaves: accepted (#391).
                !p.startsWith(`repo${sep}.git${sep}`) &&
                // Claude Code adds `**/.claude/.cc-writes/` to the global git excludes file in a
                // git checkout: content of its own, not a placeholder.
                !(kind === 'linked worktree' && /^home\/\.config(\/git(\/ignore)?)?$/.test(p)),
            );
          console.log(
            `#391 ${kind}: left after the kill ${killed.length} entries, after close: ${changed}`,
          );
          expect(changed).toEqual([]);
          // Nothing new in the shared temp dir above the test's own.
          expect(newAbove()).toEqual([]);
        } finally {
          if (h) await adapter.close(h).catch(() => undefined);
          // Whatever still runs there (the command Claude Code left), then what it left in the
          // shared temp dir, then the dirs.
          for (const p of processesIn(base)) {
            try {
              process.kill(p.pid, 'SIGKILL');
            } catch {
              // Gone.
            }
          }
          await until(() => processesIn(base).length === 0, 10_000, 'the command to end').catch(
            () => undefined,
          );
          removeSandboxResidue(shared);
          rmSync(base, { recursive: true, force: true });
          rmSync(short, { recursive: true, force: true });
        }
      },
    );
  }
});
