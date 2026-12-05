# NormaHub MCP Server

[![NormaHub](https://raw.githubusercontent.com/normahubcc/mcp-server-normahub/main/docs/images/logo.png)](https://normahub.cc)

[![npm](https://img.shields.io/npm/v/@normahub/mcp-server?style=flat-square&color=CB3837&logo=npm)](https://www.npmjs.com/package/@normahub/mcp-server)
[![Node](https://img.shields.io/badge/node-22%2B-green?style=flat-square)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg?style=flat-square)](LICENSE)

Official [Model Context Protocol (MCP)](https://modelcontextprotocol.io) server
for [NormaHub](https://normahub.cc) — compare multiple LLMs side-by-side, route
tasks by live price and context window, call OpenAI/Anthropic/Google/xAI/DeepSeek
models, and generate images directly from your IDE or AI client.

Unlike generic OpenAI wrappers:

- **Live catalog & pricing (`GET /api/v1/public/models`):** models, endpoints,
  prompt-caching discounts, and prices come directly from NormaHub with a
  30-model non-video offline snapshot fallback.
- **Native multi-protocol routing:** `/v1/messages`-only models such as
  `claude-opus-5-5` work out of the box alongside `/v1/chat/completions` models.
- **Cross-model comparison (`normahub_compare_models`):** run the same prompt
  across 2-4 models in parallel and inspect latency, tokens, and USD cost.
- **Hardened HTTP transport:** loopback bind (`127.0.0.1`) by default, Host
  and Origin DNS-rebinding guards, timing-safe Bearer auth or key passthrough,
  bounded bodies, and clean `SIGTERM` shutdown.

## Capabilities (7 Tools, 3 Resources, 3 Prompts)

### Tools

Every tool declares standard MCP `ToolAnnotations` (`readOnlyHint`,
`destructiveHint`, `idempotentHint`, `openWorldHint`) and validates both inputs
and `structuredContent` outputs against JSON Schema.

| Tool | Purpose | Hints |
| --- | --- | --- |
| `normahub_list_models` | Filter & paginate live catalog | readOnly |
| `normahub_recommend_model` | Cost/capability model router | readOnly |
| `normahub_estimate_cost` | Project token/cache or image USD | readOnly |
| `normahub_get_balance` | Verify key & read balance | readOnly |
| `normahub_prompt_model` | Prompt LLM (JSON & `/v1/messages`) | openWorld |
| `normahub_compare_models` | Parallel 2-4 model comparison | openWorld |
| `normahub_generate_image` | Generate images (image/URL) | openWorld |

### Resources & Completions

- `normahub://models` — normalized non-video JSON catalog.
- `normahub://models/{id}` — `ResourceTemplate` with live model ID completion.
- `normahub://status` — gateway reachability check (works **without** an API
  key) plus live/bundled model counts.

### Dynamic Prompts

- `second_opinion` — cross-vendor comparison guide using live prices.
- `review_code` — severity-ranked code review with completable model IDs.
- `cost_optimize_route` — primary/fallback routing analysis from live pricing.

## Quick Start (Stdio Clients)

Requirements: Node.js `>= 22` and an API key from
[normahub.cc/dashboard](https://normahub.cc/dashboard) for paid inference tools
(catalog, recommendation, estimation, and gateway status work without a key).

### Claude Desktop & Cursor (User Scope)

Add to `claude_desktop_config.json` or `~/.cursor/mcp.json`:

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
      "description": "NormaHub API key",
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

By default `normahub-mcp-http` binds `127.0.0.1:3001` (`POST /mcp`,
`GET /health`). Non-loopback binding (`0.0.0.0`) refuses to start unless
protected by `NORMAHUB_MCP_AUTH_TOKEN`, `NORMAHUB_MCP_PASSTHROUGH_AUTH=1`, or
explicit `--unsafe-no-auth`.

```bash
# Option A: Shared server key protected by static Bearer token
HOST=0.0.0.0 NORMAHUB_MCP_AUTH_TOKEN="strong-secret" \
  NORMAHUB_API_KEY="nr_hub_your_key" npx -y -p @normahub/mcp-server \
  normahub-mcp-http

# Option B: Per-caller API key passthrough via Docker (default in Dockerfile)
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
npm test            # 100% offline test suite (no external network calls)
npm run update:snapshot
npm run check:release
```

## License

[MIT](LICENSE)
