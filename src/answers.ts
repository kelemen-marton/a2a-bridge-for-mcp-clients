/**
 * What the user answered about a plain-mode agent, kept per agent next to the saved sign-ins:
 *
 * - how many tools it forwards: 256 by default, and up to 1024 when the user approves more (asked once
 *   its server lists more than its limit) or its profile sets `forwardedTools.max`;
 * - whether its MCP Apps views go to clients that don't declare they render them (asked once, after a
 *   sign-in, when its server offers views), unless its profile sets `relay.apps`.
 */
import { join } from 'node:path';
import { z } from 'zod';
import type { Config } from './config.ts';
import { PrivateJsonFile } from './store.ts';

/** Tools forwarded per agent unless the user or the profile allows more. */
export const DEFAULT_PLAIN_TOOLS = 256;
/** Tools forwarded per agent at most, whatever is approved. */
export const MAX_PLAIN_TOOLS = 1024;

const Count = z.number().int().min(1).max(MAX_PLAIN_TOOLS);
const Entry = z.object({
  approved: Count.optional(),
  declined: z.number().int().min(1).optional(),
  views: z.enum(['if-declared', 'always']).optional(),
});
/**
 * The user's answers for one agent: the tool limit they approved, or the tool count they declined to
 * forward; and where its views go (`always` when they agreed to show them in clients that don't say).
 */
export type AgentAnswer = z.infer<typeof Entry>;

/**
 * The user's answers, by agent. The file starts with `_`, which no agent name does, so it can't be
 * mistaken for an agent's saved sign-in in the same directory.
 */
export class AgentAnswers {
  readonly #file: PrivateJsonFile<Record<string, unknown>>;

  constructor(config: Config) {
    this.#file = new PrivateJsonFile(join(config.credentialsDir, '_answers.json'), { maxBytes: 256 * 1024 });
  }

  async get(agent: string): Promise<AgentAnswer> {
    const all = await this.#file.load().catch(() => undefined);
    const entry = Entry.safeParse(all?.[agent]);
    return entry.success ? entry.data : {};
  }

  /** Records an answer; other bridge processes may write the same file, so it is read and written under its lock. */
  async set(agent: string, answer: AgentAnswer): Promise<void> {
    await this.#file.withLock(async () => {
      const loaded = await this.#file.load().catch(() => undefined);
      const all = typeof loaded === 'object' && loaded !== null && !Array.isArray(loaded) ? loaded : {};
      await this.#file.save({ ...all, [agent]: answer });
    });
  }
}
