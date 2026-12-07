/**
 * How many tools a plain-mode agent forwards: 256 by default, and up to 1024 when the user approves
 * more for that agent (asked once its server lists more than its limit) or its profile sets
 * `forwardedTools.max`. The user's answers are kept per agent next to the saved sign-ins.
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
const Entry = z.object({ approved: Count.optional(), declined: z.number().int().min(1).optional() });
/** What the user answered for one agent: the limit they approved, or the tool count they declined to forward. */
export type ToolLimitAnswer = z.infer<typeof Entry>;

/**
 * The user's answers, by agent. The file starts with `_`, which no agent name does, so it can't be
 * mistaken for an agent's saved sign-in in the same directory.
 */
export class ToolLimits {
  readonly #file: PrivateJsonFile<Record<string, unknown>>;

  constructor(config: Config) {
    this.#file = new PrivateJsonFile(join(config.credentialsDir, '_tool-limits.json'), { maxBytes: 256 * 1024 });
  }

  async get(agent: string): Promise<ToolLimitAnswer> {
    const all = await this.#file.load().catch(() => undefined);
    const entry = Entry.safeParse(all?.[agent]);
    return entry.success ? entry.data : {};
  }

  /** Records an answer; other bridge processes may write the same file, so it is read and written under its lock. */
  async set(agent: string, answer: ToolLimitAnswer): Promise<void> {
    await this.#file.withLock(async () => {
      const loaded = await this.#file.load().catch(() => undefined);
      const all = typeof loaded === 'object' && loaded !== null && !Array.isArray(loaded) ? loaded : {};
      await this.#file.save({ ...all, [agent]: answer });
    });
  }
}
