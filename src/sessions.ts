/**
 * The conversations (A2A contexts) this client started, kept on disk so the
 * user can get back to them after the MCP client or the bridge restarts.
 *
 * The agent owns the task lifecycle and is asked for the current state; the
 * client only remembers where each conversation lives (agent, site, routing)
 * and the last state it saw, to continue an interrupted task or start a new
 * one after a terminal state. Several bridge processes (one per MCP client)
 * share the file under its lock.
 */
import type { Routing, TaskState } from './a2a.ts';
import type { RouteKind } from './addressing.ts';
import { errorMessage } from './http.ts';
import { log } from './log.ts';
import { PrivateJsonFile } from './store.ts';
import { oneLine } from './text.ts';

export interface TaskRecord {
  id: string;
  state: TaskState;
  updatedAt: number;
}

export interface SessionRecord {
  agent: string;
  site?: string;
  contextId: string;
  /** The start of the first message, to recognise the conversation. */
  title: string;
  target?: string;
  route: RouteKind;
  routing: Routing;
  metadata?: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
  /** Oldest first; the last one is the context's current task. */
  tasks: TaskRecord[];
  /** Set when the agent no longer knows the task (e.g. the app was reinstalled). */
  lost?: string;
}

interface SessionFile {
  version: 1;
  sessions: SessionRecord[];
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
}

/** What `ask_agent` learned about a conversation after a call. */
export interface SessionUpdate {
  agent: string;
  site?: string;
  contextId: string;
  taskId?: string;
  state?: TaskState;
  /** Used only when the session is new. */
  title?: string;
  target?: string;
  route: RouteKind;
  routing: Routing;
  metadata?: Record<string, unknown>;
}

export class SessionStore {
  readonly #file: PrivateJsonFile<SessionFile>;
  readonly #maxSessions: number;
  readonly #maxAgeMs: number;
  readonly #now: () => number;

  constructor(file: string, { maxSessions = 500, maxAgeMs = 30 * 24 * 3600_000, now = Date.now }: SessionStoreOptions = {}) {
    this.#file = new PrivateJsonFile<SessionFile>(file);
    this.#maxSessions = maxSessions;
    this.#maxAgeMs = maxAgeMs;
    this.#now = now;
  }

  /** All sessions, newest first. Never throws: an unreadable store is empty. */
  async all(): Promise<SessionRecord[]> {
    try {
      const data = await this.#file.load();
      return [...(Array.isArray(data?.sessions) ? data.sessions : [])].sort((a, b) => b.updatedAt - a.updatedAt);
    } catch (err) {
      log(`Sessions unavailable: ${errorMessage(err)}`);
      return [];
    }
  }

  /** The session of an agent that a contextId or taskId belongs to. */
  async find(agent: string, { contextId, taskId }: { contextId?: string; taskId?: string }): Promise<SessionRecord | undefined> {
    if (!contextId && !taskId) return undefined;
    const sessions = await this.all();
    return sessions.find(
      (s) => s.agent === agent && ((contextId && s.contextId === contextId) || (taskId && s.tasks.some((t) => t.id === taskId))),
    );
  }

  /** Records a call's outcome: creates the session or updates its routing and task states. */
  async record(update: SessionUpdate): Promise<void> {
    await this.#change((sessions) => {
      const now = this.#now();
      let session = sessions.find((s) => s.agent === update.agent && s.contextId === update.contextId);
      if (!session) {
        session = {
          agent: update.agent,
          ...(update.site ? { site: update.site } : {}),
          contextId: update.contextId,
          title: oneLine(update.title ?? '', TITLE_CHARS),
          route: update.route,
          routing: update.routing,
          createdAt: now,
          updatedAt: now,
          tasks: [],
        };
        sessions.push(session);
      }
      if (update.target) session.target = update.target;
      session.route = update.route;
      session.routing = update.routing;
      if (update.metadata) session.metadata = update.metadata;
      else delete session.metadata;
      delete session.lost;
      session.updatedAt = now;
      if (update.taskId && update.state) setTask(session, update.taskId, update.state, now);
    });
  }

  /** Updates the state a task was last seen in (get/cancel/list refreshes). */
  async setTaskState(agent: string, taskId: string, state: TaskState): Promise<void> {
    await this.#change((sessions) => {
      const session = sessions.find((s) => s.agent === agent && s.tasks.some((t) => t.id === taskId));
      if (!session) return;
      const now = this.#now();
      setTask(session, taskId, state, now);
      session.updatedAt = now;
    });
  }

  /** Marks the session of a task the agent no longer knows. */
  async markLost(agent: string, taskId: string, reason: string): Promise<void> {
    await this.#change((sessions) => {
      const session = sessions.find((s) => s.agent === agent && s.tasks.some((t) => t.id === taskId));
      if (session) session.lost = oneLine(reason, 200);
    });
  }

  /** Read-modify-write under the file's lock; best effort (sessions are a convenience). */
  async #change(fn: (sessions: SessionRecord[]) => void): Promise<void> {
    try {
      await this.#file.withLock(async () => {
        const data = await this.#file.load();
        const sessions = Array.isArray(data?.sessions) ? data.sessions : [];
        fn(sessions);
        const cutoff = this.#now() - this.#maxAgeMs;
        const kept = sessions
          .filter((s) => s.updatedAt >= cutoff)
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, this.#maxSessions);
        await this.#file.save({ version: 1, sessions: kept });
      });
    } catch (err) {
      log(`Could not save the session: ${errorMessage(err)}`);
    }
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
