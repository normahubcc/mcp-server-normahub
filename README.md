<picture>
  <source
    media="(prefers-color-scheme: dark)"
    srcset="https://raw.githubusercontent.com/normahubcc/mcp-server-normahub/main/docs/assets/hero-dark.svg"
  >
  <source
    media="(prefers-color-scheme: light)"
    srcset="https://raw.githubusercontent.com/normahubcc/mcp-server-normahub/main/docs/assets/hero-light.svg"
  >
  <img
    alt="@normahub/mcp-server"
    src="https://raw.githubusercontent.com/normahubcc/mcp-server-normahub/main/docs/assets/hero-light.svg"
  >
</picture>

[![MCP](https://img.shields.io/badge/MCP-2025--11-7B48E8?style=flat-square)](https://modelcontextprotocol.io)
[![Node](https://img.shields.io/badge/node-22%2B-16a34a?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-16a34a.svg?style=flat-square)](LICENSE)
[![normahubcc/mcp-server-normahub MCP server](https://glama.ai/mcp/servers/normahubcc/mcp-server-normahub/badges/score.svg)](https://glama.ai/mcp/servers/normahubcc/mcp-server-normahub)

Official [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server
for [Norma](https://normahub.cc) — compare multiple LLMs side-by-side, route
tasks by live price and context window, call OpenAI/Anthropic/Google/xAI/DeepSeek
models, and generate images directly from your IDE or AI client.

## Architecture

<picture>
  <source
    media="(prefers-color-scheme: dark)"
    srcset="https://raw.githubusercontent.com/normahubcc/mcp-server-normahub/main/docs/assets/architecture-dark.svg"
  >
  <source
    media="(prefers-color-scheme: light)"
    srcset="https://raw.githubusercontent.com/normahubcc/mcp-server-normahub/main/docs/assets/architecture-light.svg"
  >
  <img
    alt="Norma MCP Server Architecture"
    src="https://raw.githubusercontent.com/normahubcc/mcp-server-normahub/main/docs/assets/architecture-light.svg"
  >
</picture>

- **Live catalog (`GET /api/v1/public/models`):** models, endpoints, cache
  discounts, and USD pricing stay synchronized with a `30`-model non-video
  snapshot fallback.
- **Multi-protocol routing:** `/v1/messages`-only models like `claude-opus-5-5`
  work alongside `/v1/chat/completions` models.
- **Cross-model comparison (`normahub_compare_models`):** run the same prompt
  across `2`–`4` models in parallel and inspect latency, tokens, and USD cost.
- **Hardened HTTP transport:** `127.0.0.1` loopback bind by default, Host &
  Origin DNS-rebinding guards, timing-safe Bearer auth, `1 MiB` limit, clean
  `SIGTERM` drain.

## Capabilities (`7` Tools, `3` Resources, `3` Prompts)

### Tools

Every tool declares standard MCP `ToolAnnotations` and validates both inputs and
`structuredContent` outputs against JSON Schema (`zod`).

| Tool | Purpose | Hints |
| --- | --- | --- |
| `normahub_list_models` | Filter & paginate live catalog | readOnly |
| `normahub_recommend_model` | Cost/capability model router | readOnly |
| `normahub_estimate_cost` | Project token/cache or image USD | readOnly |
| `normahub_get_balance` | Verify key & read balance | readOnly |
| `normahub_prompt_model` | Prompt LLM (JSON & `/v1/messages`) | openWorld |
| `normahub_compare_models` | Parallel 2-4 model comparison | openWorld |
| `normahub_generate_image` | Generate images (image/URL) | openWorld |

### Resources & Dynamic Prompts

- **Resources:** `normahub://models`, `normahub://models/{id}` (live completion),
  keyless `normahub://status`.
- **Prompts:** `second_opinion`, `review_code`, `cost_optimize_route`.

## Quick Start (Stdio Clients)

Requires Node.js `>= 22` and an optional API key from
[normahub.cc/dashboard](https://normahub.cc/dashboard) for paid inference tools
(catalog browsing, recommendation, cost estimation, and status work keyless).

### Claude Desktop & Cursor (`claude_desktop_config.json` / `~/.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "normahub": {
      "command": "npx",
      "args": ["-y", "@normahub/mcp-server"],
      "env": {
        "NORMAHUB_API_KEY": "nr_hub_your_key_here"
      }
    }
  }
}
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "inputs": [
    {
      "type": "promptString",
      "id": "normahub_api_key",
      "description": "Norma API key",
      "password": true
    }
  ],
  "servers": {
    "normahub": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@normahub/mcp-server"],
      "env": {
        "NORMAHUB_API_KEY": "${input:normahub_api_key}"
      }
    }
  }
}
```

See [`examples/`](examples/README.md) for **Claude Code**, **Codex CLI**,
**Windsurf**, **Zed**, and **Continue.dev**.

## Streamable HTTP & Docker

`normahub-mcp-http` binds `127.0.0.1:3001` (`POST /mcp`, `GET /health`). Non-loopback
binding (`0.0.0.0`) refuses to start without `NORMAHUB_MCP_AUTH_TOKEN`,
`NORMAHUB_MCP_PASSTHROUGH_AUTH=1`, or explicit `--unsafe-no-auth`.

```bash
# Shared key protected by static Bearer token
HOST=0.0.0.0 NORMAHUB_MCP_AUTH_TOKEN="strong-secret" \
  NORMAHUB_API_KEY="nr_hub_your_key" npx -y -p @normahub/mcp-server \
  normahub-mcp-http

# Per-caller API key passthrough via Docker (default in Dockerfile)
docker run -p 127.0.0.1:3001:3001 ghcr.io/normahubcc/mcp-server:1.0.0
```

## Configuration Reference

| Variable | Default | Purpose |
| --- | --- | --- |
| `NORMAHUB_API_KEY` | `-` | API key for paid tools |
| `NORMAHUB_BASE_URL` | `api.normahub.cc/v1` | HTTPS gateway base URL |
| `NORMAHUB_CATALOG_URL` | Public models API | Override live catalog URL |
| `NORMAHUB_DEFAULT_MODEL` | `claude-sonnet-5-5` | Default LLM ID |
| `NORMAHUB_DEFAULT_IMAGE_MODEL` | Flagship model | Default image model ID |
| `NORMAHUB_TIMEOUT_MS` | `120000` | Full-body timeout (ms) |
| `NORMAHUB_OFFLINE` | `0` | Use snapshot only when `1` |
| `NORMAHUB_ALLOW_INSECURE_HTTP` | `0` | Permit remote `http://` |
| `NORMAHUB_MCP_AUTH_TOKEN` | `-` | Static HTTP Bearer token |
| `NORMAHUB_MCP_PASSTHROUGH_AUTH` | `0` (`1` Docker) | Forward client Bearer |
| `NORMAHUB_MCP_ALLOWED_HOSTS` | Loopback + host | Host header allowlist |
| `NORMAHUB_MCP_ALLOWED_ORIGINS` | Loopback | CORS Origin allowlist |
| `NORMAHUB_MCP_ENABLE_LEGACY_SSE` | `0` | Enable `/sse` + `/messages` |

## Development

```bash
npm ci --ignore-scripts
npm run lint
npm run typecheck
npm test            # 100% offline test suite
npm run update:snapshot
npm run check:release
```

[MIT License](LICENSE)
