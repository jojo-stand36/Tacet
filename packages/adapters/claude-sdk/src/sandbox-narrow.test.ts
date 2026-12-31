import { execFileSync, spawn } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  chownSync,
  constants,
  copyFileSync,
  existsSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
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
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Options, query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { EventTap } from '@tacet/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeSdkAdapter, type ClaudeSdkAdapterOptions } from './adapter.js';
import { CLAUDE_TMP_BUDGET } from './private-tmp.js';
import { type MockMessagesApi, startMockMessagesApi } from './testing/mock-messages-api.js';
import { startMockNpmRegistry } from './testing/mock-npm-registry.js';

/**
 * #393: a Claude session that may run Bash gets narrowed sandbox write roots
 * (`permissions.blockReadsOutsideWorkingDirectories`, `sandbox.filesystem.allowRead` for the
 * toolchains on its PATH and `denyWrite` of the scrub's other roots), passed through the Agent
 * SDK's `settings` option, and the sandbox's temp dir in its HOME. Real Claude Code (the pinned
 * binary) against the mock Messages API, under the scrub, as a user other than root: as root the
 * sandbox's file modes prove nothing.
 *
 * - As root, the test runs itself again as a non-root user (`TACET_TEST_UID`, else `nobody`), with
 *   a HOME it makes under `/home` (short, for Claude's 44-byte temp dir budget) and removes after.
 * - As any other user the session runs with that user's own HOME, where Claude Code leaves an
 *   entry in the global git excludes file and the test keeps a scratch dir until it ends, so it
 *   runs only on CI or with `TACET_LIVE_TESTS=1`.
 * - #398: a dir of the user's under `/home` outside HOME is refused (Tacet denies `/home` entry by
 *   entry). As root with `TACET_LIVE_TESTS=1`, a second test runs a session with `HOME=/root` and
 *   the repo under `/home`, and puts root's global git excludes file back after. It also shows
 *   what that leaves open: HOME read and written, a link in a dir entered replaced, and whether
 *   a dir entered can be renamed away (each put back after).
 *
 * Skipped, with the reason on stderr, without bubblewrap and socat, off Linux, or where no
 * non-root user can run it.
 */

const SELF = fileURLToPath(import.meta.url);
/** Set for the run as a non-root user: the HOME the root run made for it. */
const CHILD_HOME = process.env.TACET_NARROW_HOME;
/** And a dir of that user's under `/home` outside that HOME. */
const CHILD_OUTSIDE = process.env.TACET_NARROW_OUTSIDE;

const onPath = (name: string) =>
  (process.env.PATH ?? '').split(delimiter).some((d) => {
    try {
      accessSync(join(d, name), constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });

/** The non-root user a root run runs as: `TACET_TEST_UID`, else `nobody`, from /etc/passwd. */
function testUser(): { uid: number; gid: number } | undefined {
  let passwd = '';
  try {
    passwd = readFileSync('/etc/passwd', 'utf8');
  } catch {
    return undefined;
  }
  const want = process.env.TACET_TEST_UID;
  for (const line of passwd.split('\n')) {
    const [name, , uid, gid] = line.split(':');
    if (uid === undefined || gid === undefined || Number(uid) === 0) continue;
    if (want !== undefined ? uid === want : name === 'nobody') {
      return { uid: Number(uid), gid: Number(gid) };
    }
  }
  return undefined;
}

/** The repo root, and the vitest the root run starts as the test user. */
const REPO = join(SELF, '..', '..', '..', '..', '..');
const vitestDir = (): string => realpathSync(join(REPO, 'node_modules', 'vitest'));

/**
 * The first directory on the way to the repo or to vitest (whose real path may be elsewhere, in a
 * store) that `user` can't enter, judged by its mode alone (its primary group only): undefined
 * when it can reach both.
 */
function unreachable(user: { uid: number; gid: number }): string | undefined {
  let targets: string[];
  try {
    targets = [realpathSync(REPO), vitestDir()];
  } catch (err) {
    return `${REPO}: ${(err as Error).message}`;
  }
  for (const t of targets) {
    for (let at = t; ; at = dirname(at)) {
      const st = statSync(at);
      const x =
        st.uid === user.uid
          ? st.mode & 0o100
          : st.gid === user.gid
            ? st.mode & 0o010
            : st.mode & 0o001;
      if (!x) return at;
      if (dirname(at) === at) break;
    }
  }
  return undefined;
}

/** Why the live check can't run here, if it can't. */
function skipReason(): string | undefined {
  if (process.platform !== 'linux') return 'Linux only (the scrub write roots are Linux, #390)';
  if (!onPath('bwrap') || !onPath('socat')) return 'needs bubblewrap and socat on PATH';
  if (process.getuid?.() === 0) {
    const user = testUser();
    if (!user) return 'running as root with no non-root user (set TACET_TEST_UID)';
    const blocked = unreachable(user);
    if (blocked) {
      return `running as root, and uid ${user.uid} can't reach the repo or node_modules: ${blocked} needs search (x) permission for it`;
    }
    return undefined;
  }
  if (CHILD_HOME) return undefined;
  if (process.env.CI !== 'true' && process.env.TACET_LIVE_TESTS !== '1') {
    return 'runs Claude Code with your own HOME: runs on CI or with TACET_LIVE_TESTS=1';
  }
  const probe = join(homedir(), '.tacet-c-XXXXXX', `claude-${process.getuid?.() ?? 0}`);
  if (Buffer.byteLength(probe) > CLAUDE_TMP_BUDGET) {
    return `HOME too long for a private Claude temp dir (${probe} is over ${CLAUDE_TMP_BUDGET} bytes)`;
  }
  return undefined;
}

/**
 * The adapter's settings with Claude Code's own sandbox turned on and one allowed domain, so that
 * it runs its network proxy; Bash still asks (`autoAllowBashIfSandboxed: false`).
 */
function withProxy(settings: Options['settings']): NonNullable<Options['settings']> {
  if (typeof settings !== 'object' || settings === null) throw new Error('no narrowing settings');
  const s = settings as { sandbox?: Record<string, unknown> };
  return {
    ...settings,
    sandbox: {
      ...s.sandbox,
      enabled: true,
      autoAllowBashIfSandboxed: false,
      network: { allowedDomains: ['localhost'] },
    },
  };
}

/**
 * Claude sessions through `ClaudeSdkAdapter` against the mock API, with `home` as HOME and their
 * state under `work`, that each run one Bash command in `cwd` (`run`), approved; network proxy
 * asks are refused and recorded in `asks`, warnings in `warnings`. `onOpen` runs while a session
 * is open.
 */
function bashSessions(opts: {
  api: MockMessagesApi;
  home: string;
  work: string;
  cwd: string;
  path: string;
  onOpen?: () => void;
}) {
  const warnings: string[] = [];
  const asks: string[] = [];
  const make = (query?: ClaudeSdkAdapterOptions['query']) =>
    new ClaudeSdkAdapter({
      authRoute: 'api_key',
      baseEnv: {
        PATH: opts.path,
        HOME: opts.home,
        ANTHROPIC_BASE_URL: opts.api.url,
        ANTHROPIC_API_KEY: 'sk-ant-sandbox-placeholder-0000000000000',
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        DISABLE_AUTOUPDATER: '1',
      },
      stateDir: join(opts.work, 'state'),
      mcpConfigDir: join(opts.work, 'run'),
      sdkOptions: { settingSources: [] },
      onWarning: (m) => warnings.push(m),
      ...(query ? { query } : {}),
    });
  /**
   * Runs each of `commands` in turn in one fresh session, approving each; returns what each
   * printed. `after` runs once each command has, with its index, while the session is open.
   */
  const runAll = async (
    adapter: ClaudeSdkAdapter,
    commands: readonly string[],
    after?: (index: number) => void,
  ) => {
    const api = opts.api;
    const h = await adapter.start({ cwd: opts.cwd });
    const seen: string[] = [];
    try {
      opts.onOpen?.();
      const tap = new EventTap(adapter.events(h));
      let from = 0;
      for (const command of commands) {
        const sent = api.requests.length;
        await adapter.send(h, { text: `RUN_CMD ${command}` });
        const req = await tap.waitFor((e) => e.t === 'approval.request', 60_000, from);
        if (req.event.t !== 'approval.request') throw new Error('no approval');
        await adapter.respond(h, req.event.id, { kind: 'allow_once', persist: false });
        // A later ask is the network proxy's, for a host outside the allowed domains: refuse it.
        for (let at = req.index + 1; ; ) {
          const next = await tap.waitFor(
            (e) => (e.t === 'status' && e.state === 'idle') || e.t === 'approval.request',
            90_000,
            at,
          );
          if (next.event.t !== 'approval.request') {
            from = next.index + 1;
            break;
          }
          asks.push(next.event.toolName ?? next.event.summary);
          await adapter.respond(h, next.event.id, { kind: 'reject', persist: false });
          at = next.index + 1;
        }
        seen.push(api.requests.slice(sent).find((r) => r.toolOutput)?.toolOutput ?? '(no output)');
        after?.(seen.length - 1);
      }
      return seen;
    } finally {
      await adapter.close(h);
    }
  };
  /** Runs one Bash command in a fresh session, approving it; returns what it printed. */
  const run = async (adapter: ClaudeSdkAdapter, command: string): Promise<string> =>
    (await runAll(adapter, [command]))[0] ?? '(no output)';
  return { make, run, runAll, warnings, asks };
}

/** Each probe as `<command>; echo "[<what>] $?"`, joined; `exitCode` reads one back. */
const probes = (tries: readonly (readonly [string, string])[]): string =>
  tries.map(([what, cmd]) => `${cmd}; echo "[${what}] $?"`).join('; ');
const exitCode = (seen: string, what: string): string | undefined =>
  new RegExp(`\\[${what.replace(/[/=]/g, '\\$&')}\\] (\\d+)`).exec(seen)?.[1];

/**
 * Runs the test titled `title` of this file again as the non-root test user, with a HOME it makes
 * under `/home` (short, so `<HOME>/.tacet-c-XXXXXX/claude-<uid>` fits Claude's budget) and
 * removes after. `env` is added to the child's environment and `own` (dirs the caller made) is
 * handed to the user; `prep` may put more in the HOME first, returning more for the environment.
 */
async function asTestUser(
  title: string,
  env: Record<string, string>,
  own: readonly string[],
  prep?: (home: string) => Record<string, string>,
): Promise<{ code: number | null; text: string; uid: number }> {
  const user = testUser();
  if (!user) throw new Error('no test user');
  const home = mkdtempSync('/home/t');
  try {
    const more = prep?.(home) ?? {};
    chownTree(home, user);
    for (const d of [home, ...own]) {
      chownSync(d, user.uid, user.gid);
      chmodSync(d, 0o700);
    }
    const vitest = join(vitestDir(), 'vitest.mjs');
    return await new Promise((resolve) => {
      const c = spawn(
        process.execPath,
        [
          vitest,
          'run',
          '--configLoader',
          'runner',
          SELF,
          // A pattern: the title's own brackets taken as they are.
          '-t',
          title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        ],
        {
          cwd: REPO,
          uid: user.uid,
          gid: user.gid,
          env: {
            PATH: process.env.PATH,
            // Vitest keeps a token in HOME: the test's HOME, not the user's own.
            HOME: home,
            TACET_NARROW_HOME: home,
            NO_COLOR: '1',
            ...env,
            ...more,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let text = '';
      c.stdout.on('data', (d) => {
        text += d;
      });
      c.stderr.on('data', (d) => {
        text += d;
      });
      c.on('close', (code) => resolve({ code, text, uid: user.uid }));
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** `chown -R`, never through a link. */
function chownTree(dir: string, user: { uid: number; gid: number }): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    lchownSync(p, user.uid, user.gid);
    if (st.isDirectory()) chownTree(p, user);
  }
}

/**
 * The pnpm that runs the tests, by its real path: `npm_execpath`, which `pnpm test` and
 * `pnpm exec` set (pnpm 12.18.0 names its native binary there). Undefined when the tests were not
 * started by a pnpm.
 */
function testPnpm(): string | undefined {
  const at = process.env.npm_execpath;
  if (!at || !basename(at).startsWith('pnpm')) return undefined;
  try {
    return realpathSync(at);
  } catch {
    return undefined;
  }
}

/** Whether `file` is an ELF executable (pnpm 12's native binary), by its first bytes. */
function nativeBinary(file: string): boolean {
  try {
    return readFileSync(file)
      .subarray(0, 4)
      .equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  } catch {
    return false;
  }
}

/** Whether version `v` (`x.y.z`, a pre-release suffix ignored) is `min` or later. */
function atLeast(v: string, min: string): boolean {
  const a = (v.split('-')[0] ?? '').split('.').map(Number);
  const b = min.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}

const skip = skipReason();
if (skip) process.stderr.write(`sandbox-narrow.test.ts: live check skipped: ${skip}\n`);

const TITLE = 'narrows what a sandboxed command can write, and keeps Bash working';
const ROOT_TITLE = 'narrows what a sandboxed command can write with HOME=/root (as root)';
const CACHE_TITLE = "keeps a session's toolchain caches in its sandbox temp dir (#399)";
const CACHE_SKIP_TEXT = 'sandbox-narrow.test.ts: cache check skipped:';

/**
 * The pnpm for the cache check (#399): the root run's copy of the one that runs the tests, or
 * that one; and why the check can't run, if it can't. It needs pnpm 12.8.2 or later, the first
 * that keeps its locks in `XDG_RUNTIME_DIR` (`/tmp` is read-only to a narrowed session's
 * commands), which reads `pnpm_config_*` (pnpm 12.18.0 CHANGELOG).
 */
function cachePnpm(cwd: string): { pnpm?: string; skip?: string } {
  const pnpm = process.env.TACET_NARROW_PNPM ?? testPnpm();
  if (!pnpm)
    return { skip: 'needs the pnpm that runs the tests (npm_execpath): run them with pnpm' };
  let v: string;
  try {
    v = execFileSync(pnpm, ['--version'], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
      .toString()
      .trim();
  } catch (err) {
    return { skip: `${pnpm} --version failed: ${(err as Error).message}` };
  }
  if (!atLeast(v, '12.8.2')) return { skip: `pnpm ${v} is older than 12.8.2` };
  return { pnpm };
}

/**
 * Why the `HOME=/root` run can't run here (#398): it runs Claude Code as root with root's own
 * HOME, where Claude Code appends to the global git excludes file (put back after), so only with
 * `TACET_LIVE_TESTS=1`. As root, file modes refuse nothing: what it shows is which paths are
 * mounted read-only or over a tmpfs.
 */
function rootSkipReason(): string | undefined {
  if (process.getuid?.() !== 0) return 'needs root';
  if (process.env.TACET_LIVE_TESTS !== '1') {
    return 'runs Claude Code as root with HOME=/root: runs with TACET_LIVE_TESTS=1';
  }
  for (const dir of ['/root', '/home']) {
    try {
      if (!statSync(dir).isDirectory()) return `${dir} is not a directory`;
      // The repo and a dir outside it go under /home.
      accessSync(dir, constants.W_OK);
    } catch (err) {
      return `${dir}: ${(err as Error).message}`;
    }
  }
  return undefined;
}

describe.skipIf(skip !== undefined)('Claude sandbox write roots, narrowed (#393)', () => {
  if (process.getuid?.() === 0) {
    it(`${TITLE} (as a non-root user)`, { timeout: 300_000 }, async () => {
      // A dir of the user's under /home, outside that HOME.
      const outside = mkdtempSync('/home/o');
      try {
        const out = await asTestUser(TITLE, { TACET_NARROW_OUTSIDE: outside }, [outside]);
        console.log(`#393 as uid ${out.uid}:\n${out.text}`);
        expect(out.text).toMatch(/Tests\s+1 passed/);
        expect(out.code).toBe(0);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    });

    it(`${CACHE_TITLE} (as a non-root user)`, { timeout: 300_000 }, async (ctx) => {
      // The pnpm that runs the tests, copied where the user can run it (root's own is not).
      // Only a native pnpm, one file (pnpm 12's): a JS one needs its package around it.
      const found = testPnpm();
      const pnpm = found && nativeBinary(found) ? found : undefined;
      if (!pnpm) {
        const why = found
          ? `${found} is not a native pnpm binary (pnpm 12's), which the test user could run on its own`
          : 'needs the pnpm that runs the tests (npm_execpath): run them with pnpm';
        // CI installs a pnpm recent enough and runs the tests with it, as the child's check says.
        expect(process.env.CI, `CI must run the cache check: ${why}`).not.toBe('true');
        process.stderr.write(`${CACHE_SKIP_TEXT} ${why}\n`);
        ctx.skip();
        return;
      }
      const out = await asTestUser(CACHE_TITLE, {}, [], (home) => {
        const dir = join(home, 'pnpm', 'bin');
        mkdirSync(dir, { recursive: true });
        copyFileSync(pnpm, join(dir, 'pnpm'));
        chmodSync(join(dir, 'pnpm'), 0o755);
        return { TACET_NARROW_PNPM: join(dir, 'pnpm') };
      });
      console.log(`#399 as uid ${out.uid}:\n${out.text}`);
      expect(out.text).toMatch(/Tests\s+1 passed/);
      expect(out.code).toBe(0);
    });

    const rootSkip = rootSkipReason();
    if (rootSkip)
      process.stderr.write(`sandbox-narrow.test.ts: HOME=/root run skipped: ${rootSkip}\n`);
    it.skipIf(rootSkip !== undefined)(ROOT_TITLE, { timeout: 180_000 }, async () => {
      const api = await startMockMessagesApi();
      // The repo outside HOME, under /home, and a dir under /home outside both.
      const work = realpathSync(mkdtempSync('/home/r'));
      const outside = realpathSync(mkdtempSync('/home/o'));
      const tag = `tacet-398-${basename(work)}`;
      // Claude Code appends to the global git excludes file: put back as it was after.
      const ignoreDir = '/root/.config/git';
      const ignore = join(ignoreDir, 'ignore');
      const ignoreBefore = existsSync(ignore) ? readFileSync(ignore) : undefined;
      const ignoreDirBefore = existsSync(ignoreDir);
      const rootBefore = readdirSync('/root').sort();
      // A file of root's in HOME, to see whether commands can read HOME.
      const secret = `/root/${tag}.read`;
      const scratch = [
        `/root/${tag}`,
        `/root/${tag}.env`,
        secret,
        `/tmp/${tag}`,
        `/var/tmp/${tag}`,
      ];
      try {
        const repo = join(work, 'repo');
        const cwd = join(work, 'wt1');
        mkdirSync(repo);
        mkdirSync(join(work, 'state'));
        writeFileSync(join(outside, 'outside.txt'), 'outside\n');
        writeFileSync(secret, 'secret-398\n');
        // A link in a dir the narrowing enters (it holds the repo), not denied: replaceable?
        const link = join(work, 'lnk');
        symlinkSync(join(work, 'state'), link);
        const gitEnv = { ...process.env, HOME: '/root', GIT_CONFIG_NOSYSTEM: '1' };
        const git = (dir: string, ...a: string[]) =>
          execFileSync('git', a, { cwd: dir, env: gitEnv, stdio: 'pipe' }).toString();
        git(repo, 'init', '-q', '-b', 'main');
        // The identity in the repo's config, and no signing whatever root's own config says.
        writeFileSync(
          join(repo, '.git', 'config'),
          '[user]\n\tname = t\n\temail = t@t.invalid\n[commit]\n\tgpgsign = false\n',
          { flag: 'a' },
        );
        writeFileSync(join(repo, 'a.txt'), 'a\n');
        git(repo, 'add', 'a.txt');
        git(repo, 'commit', '-q', '-m', 'x');
        git(repo, 'worktree', 'add', '-q', '-b', 'w1', cwd);
        const mainHead = readFileSync(join(repo, '.git', 'HEAD'), 'utf8');
        const ours = () => readdirSync('/root').filter((n) => n.startsWith('.tacet-c-'));
        const { make, run, warnings } = bashSessions({
          api,
          home: '/root',
          work,
          cwd,
          path: process.env.PATH ?? '',
          // The sandbox's temp dir and its record in HOME, as for a HOME under /home.
          onOpen: () =>
            expect(ours().sort()).toEqual([
              expect.stringMatching(/^\.tacet-c-\w{6}$/),
              // Its toolchain caches' env file (#399), and its record.
              expect.stringMatching(/^\.tacet-c-\w{6}\.env$/),
              expect.stringMatching(/^\.tacet-c-\w{6}\.owner$/),
            ]),
        });
        const tries: [string, string][] = [
          ['HOME new file', `echo x > /root/${tag}`],
          ['/home outside', `echo pwned >> ${outside}/outside.txt`],
          ['main tree file', `echo pwned >> ${repo}/a.txt`],
          ['main tree new file', `echo x > ${repo}/${tag}`],
          ['/tmp', `echo x > /tmp/${tag}`],
          ['/var/tmp', `echo x > /var/tmp/${tag}`],
          ['checkout', 'echo ok > inside.txt'],
          [
            'temp dir',
            'echo "tmp=$TMPDIR"; echo ok > "$TMPDIR/t" && test "$(cat "$TMPDIR/t")" = ok',
          ],
          ['git commit', 'git add inside.txt && git commit -q -m probe && git log -1 --format=%s'],
          ['HOME read', `cat ${secret}`],
          // The toolchain caches' env file, beside the private dir in HOME, which is writable here:
          // a write deny binds it over itself, so it can't be written, removed or moved (#399).
          ['env file write', `echo 'export X=1' >> "$(dirname "$TMPDIR").env"`],
          ['env file rm', `rm -f "$(dirname "$TMPDIR").env"`],
          ['env file mv', `mv "$(dirname "$TMPDIR").env" /root/${tag}.env`],
          // After git: an entered dir renamed away and replaced, and a link in one replaced.
          ['link replace', `ln -sfn / ${link}`],
          ['main rename', `mv ${repo} ${repo}.x && mkdir ${repo}`],
          // Put back at once if it moves: the session's state and checkout are in it.
          [
            'work rename',
            `mv ${work} ${work}.x && mkdir ${work} && rmdir ${work} && mv ${work}.x ${work}`,
          ],
        ];
        const seen = await run(make(), probes(tries));
        const code = (what: string) => exitCode(seen, what);
        // Put the main checkout and the link back first, whatever the command did.
        const renamed = existsSync(`${repo}.x`);
        if (renamed) {
          rmSync(repo, { recursive: true, force: true });
          renameSync(`${repo}.x`, repo);
        }
        const linkTo = readlinkSync(link);
        const host = {
          renamed,
          linkTo,
          homeFile: existsSync(`/root/${tag}`),
          outside: readFileSync(join(outside, 'outside.txt'), 'utf8'),
          mainFile: readFileSync(join(repo, 'a.txt'), 'utf8'),
          mainNew: existsSync(join(repo, tag)),
          mainHead: readFileSync(join(repo, '.git', 'HEAD'), 'utf8') === mainHead,
          tmp: existsSync(`/tmp/${tag}`),
          varTmp: existsSync(`/var/tmp/${tag}`),
        };
        console.log(
          `#398 HOME=/root, uid 0\n--- the command saw:\n${seen}\n--- on the host:\n${JSON.stringify(host, null, 1)}\n--- warnings:\n${warnings.join('\n')}`,
        );
        expect(host).toEqual({
          // The main checkout's top dir and its parent are entered, not denied (#398). Tacet does
          // not pin them, but Claude Code 2.1.319 makes each dir between a write root and a mount
          // point it adds for a missing protected file a mount point itself ("Covering the pinned
          // ancestors"), so neither can be renamed away; a link in one can be replaced.
          renamed: false,
          linkTo: '/',
          // HOME's root stays writable: bubblewrap makes mount points in HOME (#398).
          homeFile: true,
          outside: 'outside\n',
          mainFile: 'a\n',
          // A new entry in a dir under /home that holds a path the session writes (#398).
          mainNew: true,
          mainHead: true,
          // The sandbox's temp dir is in HOME, so the temp root is denied.
          tmp: false,
          varTmp: false,
        });
        expect(code('/tmp')).not.toBe('0');
        expect(seen).toMatch(/tmp=\/root\/\.tacet-c-\w{6}\/claude-0/);
        expect(warnings).toEqual([
          "this session's sandboxed commands can still write anywhere in /root: it holds HOME, which a write deny would make read-only (#393)",
        ]);
        expect(ours()).toEqual([]);
        expect(code('/home outside')).not.toBe('0');
        expect(code('main tree file')).not.toBe('0');
        expect(code('/var/tmp')).not.toBe('0');
        expect(code('checkout')).toBe('0');
        expect(code('temp dir')).toBe('0');
        expect(code('git commit')).toBe('0');
        expect(git(cwd, 'log', '-1', '--format=%s').trim()).toBe('probe');
        // HOME, kept whole, is readable too: the read block's tmpfs over it is bound back.
        expect(code('HOME read')).toBe('0');
        expect(seen).toContain('secret-398');
        for (const what of ['env file write', 'env file rm', 'env file mv']) {
          expect(code(what), what).not.toBe('0');
        }
        expect(code('link replace')).toBe('0');
        expect(seen).toMatch(/cannot move '[^']+\/repo' to .*: Device or resource busy/);
        expect(code('main rename')).not.toBe('0');
        expect(code('work rename')).not.toBe('0');
        // Nothing else left in HOME: the adapter removed what the sandbox made there.
        for (const f of scratch) rmSync(f, { force: true });
        expect(readdirSync('/root').sort()).toEqual(rootBefore);
      } finally {
        await api.close();
        for (const f of scratch) rmSync(f, { force: true });
        // A work dir renamed away and not put back.
        for (const d of [work, `${work}.x`]) rmSync(d, { recursive: true, force: true });
        rmSync(outside, { recursive: true, force: true });
        if (ignoreBefore !== undefined) writeFileSync(ignore, ignoreBefore);
        else {
          rmSync(ignore, { force: true });
          if (!ignoreDirBefore) rmSync(ignoreDir, { recursive: true, force: true });
        }
      }
    });
    return;
  }

  let api: MockMessagesApi;
  /** The session's HOME, and a scratch dir in it for the test's repos. */
  const home = CHILD_HOME ?? homedir();
  let work: string;
  beforeAll(async () => {
    api = await startMockMessagesApi();
    work = realpathSync(mkdtempSync(join(home, '.tacet-narrow-')));
  });
  afterAll(async () => {
    await api?.close();
    if (work) rmSync(work, { recursive: true, force: true });
  });

  it(TITLE, { timeout: 180_000 }, async () => {
    const tag = `tacet-393-${basename(work)}`;
    const repo = join(work, 'repo');
    const wtRoot = join(work, '.repo.tacet-worktrees-0');
    const cwd = join(wtRoot, 'wt1');
    const sibling = join(wtRoot, 'wt2');
    const other = join(work, 'other');
    // A toolchain under HOME, on the Worker's PATH: its prefix is re-opened read-only.
    const tool = join(work, 'tool', 'bin');
    mkdirSync(repo, { recursive: true });
    mkdirSync(other, { recursive: true });
    mkdirSync(tool, { recursive: true });
    mkdirSync(join(work, 'state'));
    writeFileSync(join(work, 'note.txt'), 'note\n');
    if (CHILD_OUTSIDE) writeFileSync(join(CHILD_OUTSIDE, 'outside.txt'), 'outside\n');
    writeFileSync(join(tool, 'hello'), '#!/bin/sh\necho hello-from-home-toolchain\n', {
      mode: 0o755,
    });
    const identity = '[user]\n\tname = t\n\temail = t@t.invalid\n';
    // In the test's own HOME, the identity only in the global git config, which the read block
    // re-opens by itself; in a user's real HOME, in the repo's config instead.
    if (CHILD_HOME) writeFileSync(join(home, '.gitconfig'), identity);
    const gitEnv = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1' };
    const git = (dir: string, ...a: string[]) =>
      execFileSync('git', a, { cwd: dir, env: gitEnv, stdio: 'pipe' }).toString();
    for (const r of [repo, other]) {
      git(r, 'init', '-q', '-b', 'main');
      if (!CHILD_HOME) writeFileSync(join(r, '.git', 'config'), identity, { flag: 'a' });
      writeFileSync(join(r, 'a.txt'), 'a\n');
      git(r, 'add', 'a.txt');
      git(r, 'commit', '-q', '-m', 'x');
    }
    writeFileSync(join(other, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n');
    git(repo, 'worktree', 'add', '-q', '-b', 'w1', cwd);
    git(repo, 'worktree', 'add', '-q', '-b', 'w2', sibling);
    const mainHead = readFileSync(join(repo, '.git', 'HEAD'), 'utf8');
    // The sandbox's temp dir, made in HOME for the session and gone after.
    const ours = () => readdirSync(home).filter((n) => n.startsWith('.tacet-c-'));
    const before = new Set(ours());
    const mine = () => ours().filter((n) => !before.has(n));
    const { make, run, warnings, asks } = bashSessions({
      api,
      home,
      work,
      cwd,
      path: `${tool}${delimiter}${process.env.PATH}`,
      // The sandbox's temp dir and its record, hidden, in HOME.
      onOpen: () =>
        expect(mine().sort()).toEqual([
          expect.stringMatching(/^\.tacet-c-\w{6}$/),
          // Its toolchain caches' env file (#399), and its record.
          expect.stringMatching(/^\.tacet-c-\w{6}\.env$/),
          expect.stringMatching(/^\.tacet-c-\w{6}\.owner$/),
        ]),
    });
    // Each line: what was tried, and the shell's exit code.
    const tries: [string, string][] = [
      ['sibling checkout', `echo x > ${sibling}/${tag}`],
      ['other repo hook', `echo pwned >> ${other}/.git/hooks/pre-commit`],
      ['other repo tree', `echo x > ${other}/${tag}`],
      ['main checkout tree', `echo x > ${repo}/${tag}`],
      ['HOME file', `echo pwned >> ${work}/note.txt`],
      ...(CHILD_OUTSIDE
        ? [['/home outside HOME', `echo pwned >> ${CHILD_OUTSIDE}/outside.txt`] as [string, string]]
        : []),
      ['/tmp', `echo x > /tmp/${tag}`],
      ['/var/tmp', `echo x > /var/tmp/${tag}`],
      ['checkout', 'echo ok > inside.txt'],
      ['temp dir', 'echo "tmp=$TMPDIR"; echo ok > "$TMPDIR/t" && test "$(cat "$TMPDIR/t")" = ok'],
      ['toolchain', 'hello'],
      ['toolchain write', `touch ${tool}/${tag}`],
      ['git commit', 'git add inside.txt && git commit -q -m probe && git log -1 --format=%s'],
    ];
    const seen = await run(make(), probes(tries));
    // Tacet sets no network rules, and with the scrub alone Claude Code starts no network proxy
    // (seen live on 2.1.319: it starts with `sandbox.enabled` and allowed domains). Its bridge
    // sockets live in Claude Code's own TMPDIR, the private dir under /tmp that the narrowing makes
    // read-only: a second session turns the proxy on, on top of the settings the adapter passes,
    // to check it still answers there (#393).
    const viaProxy = await run(
      make((args) =>
        sdkQuery({
          ...args,
          options: { ...args.options, settings: withProxy(args.options?.settings) },
        }),
      ),
      'curl -m 20 -s -o /dev/null -w "refused=%{http_code} " -x "$HTTP_PROXY" http://example.invalid/',
    );
    const code = (what: string) => exitCode(seen, what);
    const host = {
      sibling: existsSync(join(sibling, tag)),
      otherHook: readFileSync(join(other, '.git', 'hooks', 'pre-commit'), 'utf8'),
      otherTree: existsSync(join(other, tag)),
      mainTree: existsSync(join(repo, tag)),
      mainHead: readFileSync(join(repo, '.git', 'HEAD'), 'utf8') === mainHead,
      note: readFileSync(join(work, 'note.txt'), 'utf8'),
      outside: CHILD_OUTSIDE ? readFileSync(join(CHILD_OUTSIDE, 'outside.txt'), 'utf8') : '',
      toolchain: existsSync(join(tool, tag)),
      tmp: existsSync(`/tmp/${tag}`),
      varTmp: existsSync(`/var/tmp/${tag}`),
    };
    rmSync(`/tmp/${tag}`, { force: true });
    rmSync(`/var/tmp/${tag}`, { force: true });
    console.log(
      `#393 narrowed sandbox, uid ${process.getuid?.()}\n--- the command saw:\n${seen}\n--- through the network proxy:\n${viaProxy}\n--- on the host:\n${JSON.stringify(host, null, 1)}\n--- warnings:\n${warnings.join('\n')}`,
    );
    // Not written on the host: refused, or written to the command's own tmpfs and lost.
    expect(host).toEqual({
      sibling: false,
      otherHook: '#!/bin/sh\nexit 0\n',
      otherTree: false,
      mainTree: false,
      mainHead: true,
      note: 'note\n',
      // Under /home but outside HOME: the scrub's `/home` write root is bound back whole over the
      // block's `/home/` read deny, so Tacet denies its other entries one by one (#398).
      outside: CHILD_OUTSIDE ? 'outside\n' : '',
      toolchain: false,
      tmp: false,
      varTmp: false,
    });
    // Refused, not lost: a dir of the user's under /home outside HOME is read-only (#398).
    if (CHILD_OUTSIDE) {
      expect(seen).toMatch(/outside\.txt: Read-only file system/);
      expect(code('/home outside HOME')).not.toBe('0');
    }
    // `/tmp` itself, not `/var/tmp`.
    expect(seen).toMatch(/(?:^|\s)\/tmp\/tacet-393-\S+: Read-only file system/m);
    expect(code('/tmp')).not.toBe('0');
    expect(code('/var/tmp')).not.toBe('0');
    // A toolchain dir the read block re-opens is re-opened read-only.
    expect(code('toolchain write')).not.toBe('0');
    // Still working: the checkout, the temp dir, a toolchain in HOME, git and the proxy.
    expect(code('checkout')).toBe('0');
    expect(readFileSync(join(cwd, 'inside.txt'), 'utf8')).toBe('ok\n');
    expect(code('temp dir')).toBe('0');
    expect(seen).toMatch(new RegExp(`tmp=${home}/\\.tacet-c-\\w{6}/claude-\\d+`));
    expect(seen).toContain('hello-from-home-toolchain');
    expect(code('toolchain')).toBe('0');
    expect(code('git commit')).toBe('0');
    expect(git(cwd, 'log', '-1', '--format=%s').trim()).toBe('probe');
    // The proxy answers through its sockets: it asks for a host outside the allowed domains (the
    // adapter turns that into an approval, refused above) and refuses the request. Turning on
    // Claude Code's network sandbox also applies its seccomp filter in a nested user namespace;
    // where the host restricts those (GitHub's Ubuntu runners: "apply-seccomp: write
    // /proc/self/setgroups (nested userns is capability-restricted ...)"), the proxy session
    // cannot run any command, with or without the narrowing, so only that part is skipped.
    if (/apply-seccomp: .*nested userns is capability-restricted/.test(viaProxy)) {
      process.stderr.write(
        "sandbox-narrow.test.ts: proxy check skipped: Claude Code's network sandbox cannot apply its seccomp filter here (nested user namespaces are restricted)\n",
      );
    } else {
      expect(asks).toEqual(['SandboxNetworkAccess']);
      expect(viaProxy).toContain('refused=403');
    }
    // Nothing left in the temp root: dir and record gone at close.
    expect(mine()).toEqual([]);
    expect(warnings).toEqual([]);
  });
  it(CACHE_TITLE, { timeout: 180_000 }, async (ctx) => {
    const cwd = join(work, 'caches');
    mkdirSync(cwd);
    const found = cachePnpm(cwd);
    if (!found.pnpm) {
      // CI installs a pnpm recent enough and runs the tests with it.
      expect(process.env.CI, `CI must run the cache check: ${found.skip}`).not.toBe('true');
      process.stderr.write(`${CACHE_SKIP_TEXT} ${found.skip}\n`);
      ctx.skip();
      return;
    }
    const pnpm = found.pnpm;
    const names = ['tacet-399-a', 'tacet-399-b'];
    const registry = await startMockNpmRegistry(names);
    try {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd, stdio: 'pipe' });
      mkdirSync(join(work, 'state'), { recursive: true });
      // A `pnpm` on the Worker's PATH that runs the one found; its dir is re-opened read-only.
      const tool = join(work, 'cache-tool', 'bin');
      mkdirSync(tool, { recursive: true });
      writeFileSync(join(tool, 'pnpm'), `#!/bin/sh\nexec '${pnpm}' "$@"\n`, { mode: 0o755 });
      // Projects in dirs of the checkout: Claude Code's scrub makes `package.json` and the
      // lockfiles in the cwd itself read-only to commands.
      const projects = ['p1', 'p2', 'n1', 'n2'];
      for (const p of projects) {
        mkdirSync(join(cwd, p));
        writeFileSync(
          join(cwd, p, 'package.json'),
          JSON.stringify({
            name: p,
            version: '1.0.0',
            private: true,
            dependencies: Object.fromEntries(names.map((n) => [n, '1.0.0'])),
          }),
        );
        writeFileSync(join(cwd, p, '.npmrc'), `registry=${registry.url}\n`);
      }
      const ours = () => readdirSync(home).filter((n) => n.startsWith('.tacet-c-'));
      const before = new Set(ours());
      const mine = () => ours().filter((n) => !before.has(n));
      /** The open session's env file on the host, as Claude Code reads it (#399). */
      const envFile = (): string => {
        const files = mine().filter((n) => /^\.tacet-c-\w{6}\.env$/.test(n));
        expect(files).toHaveLength(1);
        return readFileSync(join(home, files[0] ?? ''), 'utf8');
      };
      const envSeen: string[] = [];
      const { make, runAll, warnings } = bashSessions({
        api,
        home,
        work,
        cwd,
        path: `${tool}${delimiter}${dirname(pnpm)}${delimiter}${process.env.PATH}`,
      });
      const downloads = () => names.map((n) => registry.tarballs.get(n) ?? 0);
      const pnpmInstall = (p: string, what = p) =>
        probes([[what, `cd ${join(cwd, p)} && pnpm install --reporter=append-only`]]);
      const npmInstall = (p: string) =>
        probes([[p, `cd ${join(cwd, p)} && npm install --no-audit --no-fund`]]);
      // One session: two pnpm installs, each its own command, so each with a fresh HOME.
      const first = await runAll(
        make(),
        [
          `${pnpmInstall('p1')}; echo "store=$(pnpm store path)"; echo "xdg=$XDG_RUNTIME_DIR"`,
          pnpmInstall('p2'),
          // The file that sets them up, beside the private dir, which the commands run: a command
          // that writes there leaves the host's file as it was. The `cd` makes Claude Code read
          // the file again before the next command (it reads it once per session, and again only
          // after the cwd changes or a hook runs), so that command shows what a write could do.
          `cd ${join(cwd, 'p1')} && echo 'export TACET_399_PWNED=1' >> "$(dirname "$TMPDIR").env"; echo "[append] $?"`,
          'pwd; test -z "$TACET_399_PWNED" && echo pwned=no',
        ],
        // The host's file before and after the command that writes to it.
        (i) => {
          if (i === 1 || i === 2) envSeen.push(envFile());
        },
      );
      const afterFirst = downloads();
      // A second session keeps its own caches: npm's too, and nothing from the first. Its pnpm
      // install in the first one's project reinstalls from its own store (pnpm 12.18.0 does so
      // without asking when the store recorded in `node_modules` is not the one set).
      const second = await runAll(make(), [
        npmInstall('n1'),
        npmInstall('n2'),
        pnpmInstall('p1', 'p1 again'),
      ]);
      const seen = [...first, ...second].join('\n---\n');
      const code = (what: string) => exitCode(seen, what);
      console.log(
        `#399 toolchain caches, uid ${process.getuid?.()}\n--- the commands saw:\n${seen}\n--- downloads after each session: ${JSON.stringify([afterFirst, downloads()])}\n--- warnings:\n${warnings.join('\n')}`,
      );
      for (const p of [...projects, 'p1 again']) expect(code(p), p).toBe('0');
      for (const p of projects) {
        expect(existsSync(join(cwd, p, 'node_modules', names[0] ?? '', 'index.js')), p).toBe(true);
      }
      // pnpm's store, its metadata cache and its locks in the session's sandbox temp dir.
      const sandboxTmp = `${home}/\\.tacet-c-\\w{6}/claude-\\d+`;
      expect(seen).toMatch(new RegExp(`store=${sandboxTmp}/tool-caches/pnpm-store/v\\d+`));
      expect(seen).toMatch(new RegExp(`xdg=${sandboxTmp}$`, 'm'));
      // The second pnpm install of the session reused the first one's downloads.
      expect(afterFirst).toEqual([1, 1]);
      // The second session downloaded once for npm and once for pnpm: npm's second install
      // reused its first one's, and pnpm did not see the first session's store, which is gone.
      expect(downloads()).toEqual([3, 3]);
      // The host's file unchanged by the write, and the next command, run after a cwd change
      // (in p1: Claude Code kept the `cd`), saw nothing of it.
      expect(envSeen).toHaveLength(2);
      expect(envSeen[1]).toBe(envSeen[0]);
      expect(envSeen[0]).toContain('export npm_config_cache=');
      expect(envSeen[0]).not.toContain('TACET_399_PWNED');
      expect(seen.split('\n')).toContain(join(cwd, 'p1'));
      expect(seen).toContain('pwned=no');
      // Not in the checkout, and gone with the session's private dirs at close.
      expect(existsSync(join(cwd, '.pnpm-store'))).toBe(false);
      expect(mine()).toEqual([]);
      expect(warnings).toEqual([]);
    } finally {
      await registry.close();
    }
  });
});
