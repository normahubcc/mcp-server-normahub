# Changelog

All notable changes to `@normahub/mcp-server` are documented in this file.
Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
[SemVer](https://semver.org/).

## [1.0.0] — 2026-12-05

### Breaking Changes

- Migrated server implementation to high-level `@modelcontextprotocol/sdk`
  `McpServer` + Zod strict schemas with explicit dependency injection.
- Removed `normahub_transcribe_audio` (upstream `/v1/audio/transcriptions` is
  not offered by NormaHub; removes unauthenticated LFI/SSRF vectors).
- Hardened HTTP transport (`normahub-mcp-http`): binds `127.0.0.1` by default,
  refuses non-loopback `0.0.0.0` without authentication, disables wildcard
  CORS, enforces `Host` and `Origin` DNS-rebinding checks, and moves legacy
  `/sse` + `/messages` behind `NORMAHUB_MCP_ENABLE_LEGACY_SSE=1`.

### Added

- `normahub_compare_models`: parallel 2-4 model comparison with
  `notifications/progress` updates, latency, token usage, and USD cost table.
- `normahub_recommend_model`: deterministic cost/capability router over the
  live NormaHub catalog.
- Anthropic `/v1/messages` adapter with automatic routing for
  `/v1/messages`-only models (`claude-opus-5-5`).
- `ResourceTemplate` `normahub://models/{id}` with live model ID completion
  and dynamic catalog-driven `second_opinion`, `review_code`, and
  `cost_optimize_route` prompts.
- Structured `outputSchema` and `ToolAnnotations` across all 7 tools.
- CLI flags (`--version`, `--help`, `--host`, `--port`, `--unsafe-no-auth`)
  on `normahub-mcp-http`, `tini` entrypoint, multi-arch `docker.yml` with MCP
  `initialize` + `tools/list` smoke tests, and Biome linting.

### Fixed

- Fixed image cost estimation failing to multiply by `requests`, false `$0`
  display for `"0E-10"` unset prices, stray `/v1/video` endpoints on
  `grok-imagine-image*`, missing `Google` vendor inference for `gemini-4-*`,
  cache stampedes on catalog fetch errors, `image` MIME magic-byte detection,
  full-body HTTP timeout enforcement, `/v1/balance` 404 verification fallback,
  non-numeric `"NaN"` balance formatting, RFC 9110 `Allow` header on `405`,
  fast `closeAllConnections()` shutdown, and broken npmjs logo URL.
- Eliminated all 7 `npm audit` vulnerabilities cleanly.

## [0.2.7] — 2026-12-05

**Removed (Breaking):** Removed video generation tools, endpoints, and
video-only models from the catalog and estimator.

## [0.2.6] — 2026-11-25

**Added:** Live catalog (`GET /api/v1/public/models`),
`normahub_estimate_cost`, initial Streamable HTTP `/mcp`, `server.json`, and
`src/version.ts`.
