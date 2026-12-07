/**
 * `a2a-bridge init`: writes a starter profile file, which the user then edits. The bridge never writes the
 * profile file on its own (an administrator may ship it, and without one the built-in Rovo agent is used),
 * so this is the one way it is created for the user, and only when they ask and no file is there yet.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { DEFAULT_AGENT, parseProfiles } from './profiles.ts';

/**
 * The starter file: the Rovo agent the bridge runs without a file, and the terminal clients that render no
 * MCP Apps views (Claude Code, Codex, Gemini CLI, Qwen Code, opencode, Crush, Aider, Cursor's CLI agent),
 * as parts of their `clientInfo.name`. From then on the list is the user's to keep up to date.
 */
export function starterProfiles(): Record<string, unknown> {
  return {
    agents: { [DEFAULT_AGENT]: { preset: 'rovo' } },
    terminalClients: ['claude-code', 'codex', 'gemini-cli', 'qwen-code', 'opencode', 'crush', 'aider', 'cursor-agent'],
  };
}

/** Writes the starter file at `file`; refuses if a file is already there (it is never overwritten). */
export async function initProfiles(file: string): Promise<void> {
  const starter = starterProfiles();
  parseProfiles(starter, 'the starter profile file');
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, `${JSON.stringify(starter, null, 2)}\n`, { flag: 'wx', mode: 0o644 });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${file} already exists; init never overwrites a profile file`);
    throw err;
  }
}
