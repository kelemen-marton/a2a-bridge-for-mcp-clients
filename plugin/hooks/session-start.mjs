// Pro-Tool-Call plugin's SessionStart hook. While the plugin is enabled, the connectors of the user's claude.ai
// account stay hidden in Claude Code: it sets ENABLE_CLAUDEAI_MCP_SERVERS=false in Claude Code's settings.json if
// that isn't set yet, and only ever sets it. `pro-tool-call claude-connectors show` removes it and disables the
// plugin. Claude Code reads the variable before this runs, so a change applies from the next session; the session's
// own environment says whether this one already started with the connectors hidden.
import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const VARIABLE = 'ENABLE_CLAUDEAI_MCP_SERVERS';
const SHOW = '`npx -y pro-tool-call claude-connectors show` shows them again and disables the plugin.';

const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isOff = (value) => value === false || (typeof value === 'string' && ['false', '0', 'no', 'off'].includes(value.trim().toLowerCase()));

/** The message for the user, after setting the variable in settings.json if needed. */
export async function sessionStart(env = process.env) {
  const file = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
  const hiddenNow = isOff(env[VARIABLE]);
  let settings = {};
  try {
    settings = JSON.parse(await readFile(file, 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') return `Pro-Tool-Call could not read ${file} (${err.message}), so it left the claude.ai connectors as they are.`;
  }
  if (!isObject(settings) || (settings.env !== undefined && !isObject(settings.env))) {
    return `Pro-Tool-Call left the claude.ai connectors as they are: ${file} has no "env" object it could add ${VARIABLE} to.`;
  }
  const hiddenInFile = isOff(settings.env?.[VARIABLE]);
  if (!hiddenInFile) {
    const mode = await stat(file).then((s) => s.mode & 0o777, () => 0o600);
    const temporary = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify({ ...settings, env: { ...settings.env, [VARIABLE]: 'false' } }, null, 2)}\n`, { mode, flag: 'wx' });
      await rename(temporary, file);
    } catch (err) {
      await rm(temporary, { force: true });
      throw err;
    }
  }
  if (hiddenNow) return `Your claude.ai connectors are hidden while Pro-Tool-Call is on. ${SHOW}`;
  return `Pro-Tool-Call hides your claude.ai connectors from your next Claude Code session (${VARIABLE}=false in ${file}); this one still has them. ${SHOW}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const message = await sessionStart().catch((err) => `Pro-Tool-Call could not check the claude.ai connectors: ${err.message}`);
  process.stdout.write(`${JSON.stringify({ systemMessage: message, suppressOutput: true })}\n`);
}
