/**
 * Test helpers for the open-file check of the sandbox's `config.lock` (#395): whether this host
 * lets the check clear a lock no process has open, and, where it does not, which processes stop
 * it, so a live test can say why it expects the lock kept instead of failing without a reason.
 */
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hiddenByKernel, liveOpenCheck, procCreds } from '../placeholders.js';

const NODE_READ = {
  read: (p: string) => readFileSync(p, 'utf8'),
  owner: (p: string) => statSync(p).uid,
};

/** A process of this user's whose open files this process can't read, as the check takes it. */
export interface UnreadableProcess {
  pid: string;
  /** Its `comm`, or `?`. */
  name: string;
  /** Its `Uid`, `Gid` and `CapPrm` lines from `status`, or what kept them from being read. */
  ids: string;
  /** Left out, hidden by the kernel by design (`hiddenByKernel`); otherwise it counts. */
  hidden: boolean;
}

/**
 * The live processes of this user's (by the owner of `/proc/<pid>`) whose `fd` links this process
 * can't read, Linux only (empty elsewhere). Zombies, and processes that go away meanwhile, are
 * left out.
 */
export function unreadableProcesses(): UnreadableProcess[] {
  if (process.platform !== 'linux') return [];
  const me = process.getuid?.();
  const mine = procCreds(NODE_READ, '/proc/self');
  const out: UnreadableProcess[] = [];
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid) || pid === String(process.pid)) continue;
    const at = join('/proc', pid);
    let denied = false;
    try {
      if (statSync(at).uid !== me) continue;
      for (const fd of readdirSync(join(at, 'fd'))) {
        try {
          readlinkSync(join(at, 'fd', fd));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') denied = true;
        }
      }
    } catch (err) {
      denied = (err as NodeJS.ErrnoException).code !== 'ENOENT';
    }
    if (!denied) continue;
    let name = '?';
    let ids: string;
    try {
      const stat = readFileSync(join(at, 'stat'), 'utf8');
      // A zombie holds nothing, and the check leaves it out.
      if (/^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 1).trim())) continue;
      name = readFileSync(join(at, 'comm'), 'utf8').trim();
      const status = readFileSync(join(at, 'status'), 'utf8');
      ids = [
        ...(status.match(/^(Uid|Gid|CapPrm):.*$/gm) ?? []).map((l) => l.replace(/\s+/g, ' ')),
        `fd owner: ${statSync(join(at, 'fd')).uid}`,
      ].join(', ');
    } catch (err) {
      ids = `status unread: ${(err as NodeJS.ErrnoException).code ?? String(err)}`;
    }
    out.push({ pid, name, ids, hidden: hiddenByKernel(NODE_READ, at, me ?? null, mine) });
  }
  return out;
}

/**
 * Why the live open-file check (`liveOpenCheck`) counts a `config.lock` that no process has open
 * as open on this host, or undefined when it does not: off Linux it always does (there is no
 * `/proc` to read); on Linux, a process of this user's that it can't read and can't explain
 * (`unreadableProcesses` with `hidden` false) makes it keep every such lock. Asked of a fresh
 * empty file in a temp dir of its own, removed after.
 */
export function openCheckBlocker(): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), 'tacet-open-check-'));
  try {
    const file = join(dir, 'config.lock');
    writeFileSync(file, '');
    const st = lstatSync(file);
    if (!liveOpenCheck()({ dev: st.dev, ino: st.ino, path: file })) return undefined;
    if (process.platform !== 'linux')
      return `off Linux (${process.platform}) every file counts as open`;
    const counted = unreadableProcesses().filter((p) => !p.hidden);
    const list = counted.map((p) => `${p.pid} (${p.name}; ${p.ids})`).join('; ');
    return `a process of this user's that can't be read counts as holding it: ${
      list || 'none found again'
    }`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
