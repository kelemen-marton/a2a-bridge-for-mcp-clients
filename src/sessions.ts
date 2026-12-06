/**
 * The conversations (A2A contexts) this client started, kept on disk so the
 * user can get back to them after the MCP client or the bridge restarts.
 *
 * The agent owns the task lifecycle and is asked for the current state; the
 * client only remembers where each conversation lives (agent, site, routing)
 * and the last state it saw, to continue an interrupted task or start a new
 * one after a terminal state. Several bridge processes (one per MCP client)
 * share the file under its lock; each lists only its own client's sessions.
 *
 * The file is data, not configuration: it is schema-checked and size-capped
 * on load, ids are only kept in the form the tools accept, and interface URLs
 * are never stored (they are derived from the agent card again on use).
 */
import { z } from 'zod';
import type { Routing, TaskState } from './a2a.ts';
import type { RouteKind } from './addressing.ts';
import { errorMessage } from './http.ts';
import { log } from './log.ts';
import { PrivateJsonFile } from './store.ts';
import { oneLine } from './text.ts';

/** The ids the tools accept (`ID` in server.ts); anything else is not saved. */
export const SESSION_ID = /^[\w.:-]{1,200}$/;
const isId = (v: unknown): v is string => typeof v === 'string' && SESSION_ID.test(v);

const STATES = ['submitted', 'working', 'input-required', 'auth-required', 'completed', 'failed', 'canceled', 'rejected', 'unknown'] as const;

const TaskRecordSchema = z.object({
  id: z.string().regex(SESSION_ID),
  state: z.enum(STATES),
  updatedAt: z.number(),
});

const SessionRecordSchema = z.object({
  agent: z.string().max(64),
  site: z.string().max(253).optional(),
  client: z.string().max(100).optional(),
  contextId: z.string().regex(SESSION_ID),
  title: z.string().max(200),
  target: z.string().max(64).optional(),
  route: z.enum(['agent', 'tenant', 'extension', 'instruction', 'none']),
  routing: z.object({
    tenant: z.string().max(200).optional(),
    extensions: z.array(z.string().max(500)).max(10).optional(),
  }),
  metadata: z.record(z.string(), z.unknown()).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  tasks: z.array(TaskRecordSchema).max(50),
  lost: z.string().max(200).optional(),
});

export type TaskRecord = z.infer<typeof TaskRecordSchema>;
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

interface SessionFile {
  version: 1;
  sessions: SessionRecord[];
}

/** Valid records of a loaded file; anything malformed is dropped. */
function validSessions(data: unknown): SessionRecord[] {
  if (typeof data !== 'object' || data === null || (data as { version?: unknown }).version !== 1) return [];
  const raw = (data as { sessions?: unknown }).sessions;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r) => {
    const parsed = SessionRecordSchema.safeParse(r);
    return parsed.success ? [parsed.data] : [];
  });
}

const TERMINAL = new Set<TaskState>(['completed', 'failed', 'canceled', 'rejected']);
const INTERRUPTED = new Set<TaskState>(['input-required', 'auth-required']);
export const isTerminalState = (state: TaskState): boolean => TERMINAL.has(state);
export const isInterruptedState = (state: TaskState): boolean => INTERRUPTED.has(state);

const MAX_TASKS_PER_SESSION = 20;
const TITLE_CHARS = 80;

export interface SessionStoreOptions {
  maxSessions?: number;
  maxAgeMs?: number;
  now?: () => number;
  /** Make an existing parent directory private (only for the credentials directory). */
  tightenDir?: boolean;
  /** Save message titles (default true). When false, titles are never saved and existing ones are cleared on the next write. */
  titles?: boolean;
}

/** Identifies one conversation: an agent's context on one site. */
export interface SessionKey {
  agent: string;
  site?: string;
}

/** What `ask_agent` learned about a conversation after a call. */
export interface SessionUpdate extends SessionKey {
  contextId: string;
  taskId?: string;
  state?: TaskState;
  /** The MCP client that started it; used only when the session is new. */
  client?: string;
  /** Used only when the session is new. */
  title?: string;
  target?: string;
  route: RouteKind;
  routing: Routing;
  metadata?: Record<string, unknown>;
}

const sameKey = (s: SessionRecord, key: SessionKey): boolean => s.agent === key.agent && (s.site ?? '') === (key.site ?? '');

/** Interface URLs are never stored: they come from the card on use. */
const storedRouting = (routing: Routing): SessionRecord['routing'] => ({
  ...(routing.tenant ? { tenant: routing.tenant } : {}),
  ...(routing.extensions?.length ? { extensions: routing.extensions.slice(0, 10) } : {}),
});

export class SessionStore {
  readonly #file: PrivateJsonFile<SessionFile>;
  readonly #maxSessions: number;
  readonly #maxAgeMs: number;
  readonly #now: () => number;
  readonly #titles: boolean;

  constructor(
    file: string,
    { maxSessions = 500, maxAgeMs = 30 * 24 * 3600_000, now = Date.now, tightenDir = false, titles = true }: SessionStoreOptions = {},
  ) {
    this.#file = new PrivateJsonFile<SessionFile>(file, { tightenDir, maxBytes: 4 * 1024 * 1024 });
    this.#maxSessions = maxSessions;
    this.#maxAgeMs = maxAgeMs;
    this.#now = now;
    this.#titles = titles;
  }

  /** Valid, unexpired sessions, newest first. Never throws: an unreadable store is empty. */
  async all(): Promise<SessionRecord[]> {
    try {
      const cutoff = this.#now() - this.#maxAgeMs;
      return validSessions(await this.#file.load())
        .filter((s) => s.updatedAt >= cutoff)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } catch (err) {
      log(`Sessions unavailable: ${errorMessage(err)}`);
      return [];
    }
  }

  /**
   * The sessions of an agent that a contextId or taskId belongs to, on any
   * site (a site's ids mean nothing on another, so callers pick by site).
   */
  async find(agent: string, { contextId, taskId }: { contextId?: string; taskId?: string }): Promise<SessionRecord[]> {
    if (!contextId && !taskId) return [];
    return (await this.all()).filter(
      (s) => s.agent === agent && ((contextId && s.contextId === contextId) || (taskId && s.tasks.some((t) => t.id === taskId))),
    );
  }

  /** Records a call's outcome: creates the session or updates its routing and task states. */
  async record(update: SessionUpdate): Promise<void> {
    if (!isId(update.contextId) || (update.taskId !== undefined && !isId(update.taskId))) {
      log(`Not saving a conversation with ids outside the accepted form (agent ${update.agent})`);
      return;
    }
    await this.#change((sessions) => {
      const now = this.#now();
      let session = sessions.find((s) => sameKey(s, update) && s.contextId === update.contextId);
      if (!session) {
        session = {
          agent: update.agent,
          ...(update.site ? { site: update.site } : {}),
          ...(update.client ? { client: oneLine(update.client, 100) } : {}),
          contextId: update.contextId,
          title: this.#titles ? oneLine(update.title ?? '', TITLE_CHARS) : '',
          route: update.route,
          routing: storedRouting(update.routing),
          createdAt: now,
          updatedAt: now,
          tasks: [],
        };
        sessions.push(session);
      }
      if (update.target) session.target = update.target;
      session.route = update.route;
      session.routing = storedRouting(update.routing);
      if (update.metadata) session.metadata = update.metadata;
      else delete session.metadata;
      delete session.lost;
      session.updatedAt = now;
      if (update.taskId && update.state) setTask(session, update.taskId, update.state, now);
    });
  }

  /** Updates the state a task was last seen in (get/cancel/list refreshes). */
  async setTaskState(key: SessionKey, taskId: string, state: TaskState): Promise<void> {
    await this.#change((sessions) => {
      const session = sessions.find((s) => sameKey(s, key) && s.tasks.some((t) => t.id === taskId));
      if (!session) return;
      const now = this.#now();
      setTask(session, taskId, state, now);
      session.updatedAt = now;
    });
  }

  /**
   * Several task updates in one read-modify-write: new states, and tasks the agent no longer knows.
   * Used when many tasks are refreshed at once, instead of one locked rewrite per task.
   */
  async updateTasks(updates: Array<{ key: SessionKey; taskId: string } & ({ state: TaskState } | { lost: string })>): Promise<void> {
    if (!updates.length) return;
    await this.#change((sessions) => {
      const now = this.#now();
      for (const update of updates) {
        const session = sessions.find((s) => sameKey(s, update.key) && s.tasks.some((t) => t.id === update.taskId));
        if (!session) continue;
        if ('lost' in update) session.lost = oneLine(update.lost, 200);
        else {
          setTask(session, update.taskId, update.state, now);
          session.updatedAt = now;
        }
      }
    });
  }

  /** Marks the session of a task the agent no longer knows. */
  async markLost(key: SessionKey, taskId: string, reason: string): Promise<void> {
    await this.#change((sessions) => {
      const session = sessions.find((s) => sameKey(s, key) && s.tasks.some((t) => t.id === taskId));
      if (session) session.lost = oneLine(reason, 200);
    });
  }

  /**
   * Removes the unexpired conversations `match` selects, deciding under the
   * file's lock, so a conversation another process just changed is judged as
   * it is now. Unlike the other writes this one throws, so the caller can tell
   * the user it failed. Returns the conversations removed.
   */
  async forget(match: (session: SessionRecord) => boolean): Promise<SessionRecord[]> {
    let removed: SessionRecord[] = [];
    await this.#write((sessions) => {
      const cutoff = this.#now() - this.#maxAgeMs;
      removed = sessions.filter((s) => s.updatedAt >= cutoff && match(s));
      for (const s of removed) sessions.splice(sessions.indexOf(s), 1);
    });
    return removed.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** Read-modify-write; best effort (sessions are a convenience). */
  async #change(fn: (sessions: SessionRecord[]) => void): Promise<void> {
    try {
      await this.#write(fn);
    } catch (err) {
      log(`Could not save the session: ${errorMessage(err)}`);
    }
  }

  /** Read-modify-write under the file's lock. */
  async #write(fn: (sessions: SessionRecord[]) => void): Promise<void> {
    await this.#file.withLock(async () => {
      const sessions = validSessions(await this.#file.load());
      fn(sessions);
      const cutoff = this.#now() - this.#maxAgeMs;
      const kept = sessions
        .filter((s) => s.updatedAt >= cutoff)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, this.#maxSessions);
      // With titles turned off, titles saved earlier go on the next write.
      if (!this.#titles) for (const s of kept) s.title = '';
      await this.#file.save({ version: 1, sessions: kept });
    });
  }
}

function setTask(session: SessionRecord, id: string, state: TaskState, now: number): void {
  const existing = session.tasks.find((t) => t.id === id);
  if (existing) {
    existing.state = state;
    existing.updatedAt = now;
  } else {
    session.tasks.push({ id, state, updatedAt: now });
    if (session.tasks.length > MAX_TASKS_PER_SESSION) session.tasks.splice(0, session.tasks.length - MAX_TASKS_PER_SESSION);
  }
}

/** The context's current task: the newest one. */
export const currentTask = (session: SessionRecord): TaskRecord | undefined => session.tasks.at(-1);
