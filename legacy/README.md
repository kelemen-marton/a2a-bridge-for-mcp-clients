# a2a-bridge-for-mcp-clients

This package is now **[pro-tool-call](https://www.npmjs.com/package/pro-tool-call)**. It installs `pro-tool-call` and runs it, and
keeps the `a2a-bridge-for-mcp-clients` and `a2a-bridge` commands, so existing MCP client entries keep working. Switch them to
`npx -y pro-tool-call` when convenient. Your environment variables and config folder keep working too; see
[Renamed from a2a-bridge-for-mcp-clients](https://github.com/kelemen-marton/pro-tool-call#renamed-from-a2a-bridge-for-mcp-clients).

## Publishing (maintainers)

Its `version` and its `pro-tool-call` dependency follow the main package (a test checks this). After a `pro-tool-call` release is on
npm, publish this one from this folder, then mark it deprecated once:

```bash
npm publish --access public
npm deprecate a2a-bridge-for-mcp-clients "Renamed to pro-tool-call: use npx -y pro-tool-call"
```
