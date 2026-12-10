import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  CONDUCTOR_LOCAL_EVENT_NAMESPACES,
  EVENT_BATCH_MAX_BYTES,
  EventEnvelope,
  isForwardable,
  type Projection,
  TacetEventParams,
  type TaskState,
  type TasksState,
  tasksProjection,
} from '@tacet/core';
import { conductorStatePaths, type EventStore, liveReplay, openEventStore } from '@tacet/core/node';

/** Where a replica stands: the Mini-conductor log it copies and the `seq` it has through. */
export interface ReplicaCursor {
  logId: string;
  seq: number;
}

/** What taking a batch came to. A violation closes the connection (1008). */
export type TakeResult =
  | { ok: true; stored: number; skipped: number }
  | { ok: false; violation: string };

/** Task states a task does not leave (A2A's terminal states): the Mini-conductor's own set. */
export const FINISHED_TASK_STATES: ReadonlySet<TaskState> = new Set([
  'completed',
  'failed',
  'canceled',
  'rejected',
]);

/**
 * When each task id of a replica last had an event (ms since the epoch, the envelope's `ts`): what
 * replica retention measures age by (#334). Any event that names the task counts, one the task
 * projection skips included. Folded in place, since only `liveReplay` holds a state of it.
 */
const lastEventAt: Projection<Map<string, number>> = {
  name: 'replica-task-last-event',
  initial: () => new Map(),
  apply(state, e) {
    if (e.taskId === undefined) return state;
    const at = Date.parse(e.ts);
    if (!Number.isNaN(at) && at > (state.get(e.taskId) ?? Number.NEGATIVE_INFINITY)) {
      state.set(e.taskId, at);
    }
    return state;
  },
};

/**
 * The task ids of a replica that retention may delete (#334): every task of a tree (a task, its
 * sub-tasks and its parent, as `task.created` links them) none of whose tasks is unfinished and
 * none of which had an event at or after `before` (ms); and the ids events name whose task the
 * replica does not have (no `task.created`), once their last event is as old. A tree with an
 * unfinished task is kept whole, so the tasks of unfinished work fold exactly as before: the task
 * projection folds each task from its own events only, and none of those goes.
 */
export function expiredTaskIds(
  tasks: TasksState,
  lastEvent: ReadonlyMap<string, number>,
  before: number,
): string[] {
  const old = (id: string) => (lastEvent.get(id) ?? Number.POSITIVE_INFINITY) < before;
  // A tree is a connected part of the parent links: safe even if a log's links make a cycle.
  const links = new Map<string, string[]>();
  const link = (a: string, b: string) => {
    let l = links.get(a);
    if (!l) {
      l = [];
      links.set(a, l);
    }
    l.push(b);
  };
  for (const [id, view] of Object.entries(tasks.tasks)) {
    const parent = view.task.parentId;
    if (parent !== undefined && parent !== id && tasks.tasks[parent]) {
      link(id, parent);
      link(parent, id);
    }
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const start of Object.keys(tasks.tasks)) {
    if (seen.has(start)) continue;
    const tree: string[] = [];
    const todo = [start];
    seen.add(start);
    for (let id = todo.pop(); id !== undefined; id = todo.pop()) {
      tree.push(id);
      for (const next of links.get(id) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          todo.push(next);
        }
      }
    }
    const done = tree.every((id) => {
      const view = tasks.tasks[id];
      return view !== undefined && FINISHED_TASK_STATES.has(view.state) && old(id);
    });
    if (done) out.push(...tree);
  }
  for (const id of lastEvent.keys()) {
    if (!tasks.tasks[id] && old(id)) out.push(id);
  }
  return out;
}

const CURSOR = 'x.cursor';
const REGISTRATION = 'x.registration';
const REPO_ID = /^[0-9a-f]{16}$/;

/**
 * The Conductor's replicas of its registered repos' forwarded events (#24, ADR-003 addendum on
 * forwarding events, proposed): one event log per repo, `<state dir>/conductor/repos/<repoId>/
 * events.db`, holding the envelopes as they came (the store is idempotent on the envelope id, so a
 * resent batch changes nothing) and the cursor in the same transaction. Provenance is the
 * replica, so the connection's repo, never an envelope's `repo` field.
 */
export function replicas(stateDir: string) {
  const root = join(conductorStatePaths(stateDir).dir, 'repos');
  const open = new Map<string, EventStore>();
  const dirOf = (repoId: string) => {
    // A path part: only the id Tacet derives from a repo path.
    if (!REPO_ID.test(repoId)) throw new Error(`not a repo id: ${repoId}`);
    return join(root, repoId);
  };
  const store = (repoId: string): EventStore => {
    let s = open.get(repoId);
    if (!s) {
      const dir = dirOf(repoId);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      s = openEventStore(join(dir, 'events.db'));
      open.set(repoId, s);
    }
    return s;
  };

  return {
    cursor(repoId: string): ReplicaCursor | undefined {
      if (!existsSync(join(dirOf(repoId), 'events.db'))) return undefined;
      const raw = store(repoId).meta(CURSOR);
      if (!raw) return undefined;
      try {
        const c = JSON.parse(raw) as ReplicaCursor;
        return typeof c.logId === 'string' && Number.isInteger(c.seq) ? c : undefined;
      } catch {
        return undefined;
      }
    },

    /**
     * Take one `tacet/event` batch from the Mini-conductor of `repoId`, resumed on `logId`. The
     * batch is untrusted: each envelope is checked; one this version does not know, or that may
     * not come upward, is skipped (ADR-003 §2); one claiming to be the Conductor's own, or a
     * registry event, is a violation, as is a batch over the limits or of another log.
     */
    take(repoId: string, logId: string, params: unknown): TakeResult {
      if (Buffer.byteLength(JSON.stringify(params ?? null)) > EVENT_BATCH_MAX_BYTES) {
        return { ok: false, violation: 'event batch too large' };
      }
      const parsed = TacetEventParams.safeParse(params);
      if (!parsed.success) return { ok: false, violation: 'invalid event batch' };
      const batch = parsed.data;
      if (batch.logId !== logId) return { ok: false, violation: 'event batch of another log' };
      const keep: Record<string, unknown>[] = [];
      for (const raw of batch.events) {
        const env = EventEnvelope.safeParse(raw);
        // The envelope's shape is the protocol major's (§2): one that does not parse is a fault.
        if (!env.success) return { ok: false, violation: 'invalid event envelope' };
        const ns = env.data.type.split('.', 1)[0] ?? '';
        if (
          env.data.source.kind === 'conductor' ||
          (CONDUCTOR_LOCAL_EVENT_NAMESPACES as readonly string[]).includes(ns)
        ) {
          return { ok: false, violation: 'event batch claims the Conductor' };
        }
        // Allowlisted namespaces are kept whole, a type this version does not know included, so a
        // newer Mini-conductor's events survive until the Conductor is upgraded to read them.
        if (isForwardable(env.data.type)) keep.push(raw);
      }
      // Checked after every refusal above: a batch the cursor already covers changes nothing.
      const at = this.cursor(repoId);
      if (at && at.logId === logId && batch.throughSeq <= at.seq) {
        return { ok: true, stored: 0, skipped: batch.events.length };
      }
      const result = store(repoId).append(keep, {
        meta: { [CURSOR]: JSON.stringify({ logId, seq: batch.throughSeq }) },
      });
      return { ok: true, stored: result.appended, skipped: batch.events.length - keep.length };
    },

    /**
     * Mark the repo's replica as kept under `registration` (the `registry.repo_added` id), made if
     * need be. A replica kept under another registration is begun again first.
     */
    adopt(repoId: string, registration: string): void {
      if (this.registration(repoId) !== registration) {
        this.remove(repoId);
        store(repoId).append([], { meta: { [REGISTRATION]: registration } });
      }
    },

    /** The registration the repo's replica is kept under, if it has one. */
    registration(repoId: string): string | undefined {
      if (!open.has(repoId) && !existsSync(join(dirOf(repoId), 'events.db'))) return undefined;
      return store(repoId).meta(REGISTRATION);
    },

    /**
     * The repo's tasks as its forwarded events have them, folded incrementally (#334): only the
     * events stored since the last call are read, and the whole replica again after retention
     * deleted some. The state is shared by every caller: read it, never change it.
     */
    tasks(repoId: string): TasksState | undefined {
      if (!REPO_ID.test(repoId)) return undefined;
      if (!open.has(repoId) && !existsSync(join(dirOf(repoId), 'events.db'))) return undefined;
      return liveReplay(store(repoId), tasksProjection);
    },

    /**
     * Replica retention (#334): delete every event of the repo's finished task trees whose last
     * event is older than `before` (see `expiredTaskIds`), in one transaction. Returns how many
     * events went. Never an event of a tree with unfinished work, nor one with no task.
     */
    prune(repoId: string, before: Date): number {
      if (!REPO_ID.test(repoId)) return 0;
      if (!open.has(repoId) && !existsSync(join(dirOf(repoId), 'events.db'))) return 0;
      const s = store(repoId);
      // Synchronous from the fold to the delete: no batch is taken in between, so a task that
      // gets a new event is never judged on the events before it.
      const ids = expiredTaskIds(
        liveReplay(s, tasksProjection),
        liveReplay(s, lastEventAt),
        before.getTime(),
      );
      return s.compactTasks(ids);
    },

    /** Repo ids with a replica on disk. */
    list(): string[] {
      if (!existsSync(root)) return [];
      return readdirSync(root).filter((d) => REPO_ID.test(d));
    },

    /** Delete a repo's replica (`tacet up --remove`). */
    remove(repoId: string): void {
      open.get(repoId)?.close();
      open.delete(repoId);
      rmSync(dirOf(repoId), { recursive: true, force: true });
    },

    close(): void {
      for (const s of open.values()) s.close();
      open.clear();
    },
  };
}

/** A repo's replica directory, for `tacet up --remove` while no Conductor runs. */
export function replicaDir(stateDir: string, repoId: string): string {
  if (!REPO_ID.test(repoId)) throw new Error(`not a repo id: ${repoId}`);
  return join(conductorStatePaths(stateDir).dir, 'repos', repoId);
}
