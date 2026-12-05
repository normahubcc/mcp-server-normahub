# Client Configuration Examples

Ready-to-copy MCP configuration templates for popular clients.

> **Security Warning:** Never store your real `NORMAHUB_API_KEY` inside a
> committed repository file such as `.cursor/mcp.json` or `.vscode/mcp.json`.
> Prefer global user configs (`~/.cursor/mcp.json`) or editor secret prompts
> (`${input:normahub_api_key}` / `${env:NORMAHUB_API_KEY}`).

## 1. Claude Desktop

Copy [`claude_desktop_config.json`](claude_desktop_config.json) to:

- macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
- Linux: `~/.config/Claude/claude_desktop_config.json`
- Windows: `%APPDATA%\Claude\claude_desktop_config.json`

## 2. Claude Code

See [`claude_code.md`](claude_code.md).

## 3. Cursor

Copy [`cursor_settings.json`](cursor_settings.json) into your user config at
`~/.cursor/mcp.json`.

## 4. VS Code (Copilot Chat / Agent Mode)

Copy [`vscode_mcp.json`](vscode_mcp.json) to `.vscode/mcp.json`. It prompts
securely via `${input:normahub_api_key}` instead of storing plaintext secrets.

## 5. Windsurf

Merge [`windsurf_mcp.json`](windsurf_mcp.json) into
`~/.codeium/windsurf/mcp_config.json`.

## 6. Zed

Merge [`zed_settings.json`](zed_settings.json) into
`~/.config/zed/settings.json`.

## 7. OpenAI Codex CLI

Merge [`codex_config.toml`](codex_config.toml) into `~/.codex/config.toml`.

## 8. Continue.dev

Merge [`continue_config.json`](continue_config.json) into
`~/.continue/config.json`.

## 9. Remote / Docker Streamable HTTP

See [`http_client.json`](http_client.json). Start the HTTP server with
`NORMAHUB_MCP_AUTH_TOKEN` (static token) or
`NORMAHUB_MCP_PASSTHROUGH_AUTH=1` (forward client API keys).
