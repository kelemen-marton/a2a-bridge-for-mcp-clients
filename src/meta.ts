/** Names and metadata shared by the MCP server, CLI and registry entry. */
import { APP_DIR_NAME } from './config.ts';

/** Machine name: package, MCP server `name`, config directory. */
export const APP_NAME = APP_DIR_NAME;
/** Human-readable name shown by MCP clients and on OAuth consent screens. */
export const DISPLAY_NAME = 'A2A Bridge for MCP Agents';
/** Short command alias installed next to the full name. */
export const CLI_NAME = 'a2a-bridge';
export const VERSION = '0.2.0';
export const DESCRIPTION = 'Talk to A2A agents (Atlassian Rovo and others) from any MCP client.';
export const REPOSITORY_URL = 'https://github.com/kmarcee/a2a-bridge-for-mcp-agents';
