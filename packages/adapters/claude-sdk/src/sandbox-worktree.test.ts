import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { EventTap } from '@tacet/core/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeSdkAdapter } from './adapter.js';
import { type MockMessagesApi, startMockMessagesApi } from './testing/mock-messages-api.js';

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
      const own = readdirSync(short).filter((n) => !n.endsWith('.owner'));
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
});
