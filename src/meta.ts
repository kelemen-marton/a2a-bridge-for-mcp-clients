/** Names and metadata shared by the MCP server, CLI and registry entry. */
import { readFileSync } from 'node:fs';
import { APP_DIR_NAME } from './config.ts';
import { ICON_SVG } from './icon.ts';

/** Machine name: package, MCP server `name`, config directory. */
export const APP_NAME = APP_DIR_NAME;
/** Human-readable name shown by MCP clients and on OAuth consent screens. */
export const DISPLAY_NAME = 'A2A Bridge for MCP Clients';
/** Short command alias installed next to the full name. */
export const CLI_NAME = 'a2a-bridge';
/** From package.json (one level above both `src/` and `dist/`), so a release bumps it in one place. */
export const VERSION: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const DESCRIPTION = 'Talk to any A2A agent from your MCP client, with a built-in Atlassian Rovo preset.';
export const REPOSITORY_URL = 'https://github.com/kelemen-marton/a2a-bridge-for-mcp-clients';

/** Icons sent in the MCP server info. The SVG is inline, so clients that show it fetch nothing. */
export const ICONS = [
  { src: `data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString('base64')}`, mimeType: 'image/svg+xml', sizes: ['any'] },
];
