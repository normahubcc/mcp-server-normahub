#!/usr/bin/env node
/**
 * Stdio entry point for MCP clients (Claude Desktop, Claude Code, Cursor, VS Code, Windsurf, Zed, Codex).
 */

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CatalogService } from "./catalog/index.js";
import { NormaHubClient } from "./client/index.js";
import { formatStartupDiagnostics, loadConfig } from "./config.js";
import { createNormaHubServer } from "./server.js";
import { VERSION } from "./version.js";

function usage(): string {
  return [
    `Norma MCP Server ${VERSION} (@normahub/mcp-server)`,
    "",
    "Usage:",
    "  normahub-mcp                 start the stdio MCP server (JSON-RPC 2.0 on stdin/stdout)",
    "  normahub-mcp-http            start the Streamable HTTP MCP server (default 127.0.0.1:3001)",
    "  normahub-mcp --version       print the version",
    "  normahub-mcp --help          print this help",
    "",
    "Environment:",
    "  NORMAHUB_API_KEY             API key from https://normahub.cc/dashboard (required for chat/image/balance)",
    "  NORMAHUB_BASE_URL            default https://api.normahub.cc/v1",
    "  NORMAHUB_CATALOG_URL         default https://api.normahub.cc/api/v1/public/models",
    "  NORMAHUB_DEFAULT_MODEL       default claude-sonnet-5-5",
    "  NORMAHUB_DEFAULT_IMAGE_MODEL optional override for default image generation model",
    "  NORMAHUB_TIMEOUT_MS          request timeout in ms (default 120000)",
    "  NORMAHUB_OFFLINE             set to 1 to skip live catalog fetches and use snapshot",
    "",
    "Quick Client Config (Claude Desktop / ~/.cursor/mcp.json):",
    "  {",
    '    "mcpServers": {',
    '      "normahub": {',
    '        "command": "npx",',
    '        "args": ["-y", "@normahub/mcp-server"],',
    '        "env": { "NORMAHUB_API_KEY": "nr_hub_..." }',
    "      }",
    "    }",
    "  }",
    "",
  ].join("\n");
}

function handleCli(argv: readonly string[]): boolean {
  if (argv.includes("--version") || argv.includes("-V")) {
    process.stdout.write(`${VERSION}\n`);
    return true;
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(usage());
    return true;
  }
  return false;
}

function logStdioStartupBanner(config: ReturnType<typeof loadConfig>): void {
  const useColor = process.stderr.isTTY && !("NO_COLOR" in process.env);
  const paint = (text: string, code: string): string =>
    useColor ? `\x1b[${code}m${text}\x1b[0m` : text;

  const keyMode = config.apiKey
    ? paint("API key configured", "32")
    : paint("keyless mode (catalog & status only)", "33");

  if (process.stderr.isTTY) {
    console.error(
      `${paint(`◆ Norma MCP Server ${VERSION}`, "35;1")} ${paint("(stdio, MCP 2025-11)", "2")}`,
    );
    console.error(
      `  ${paint("Gateway:", "2")} ${config.baseUrl}  ·  ${paint("Auth:", "2")} ${keyMode}`,
    );
  } else {
    console.error(`Norma MCP Server ${VERSION} ready on stdio.`);
  }

  if (process.stdin.isTTY) {
    console.error(
      paint(
        "  Interactive TTY detected: waiting for JSON-RPC messages on stdin (Ctrl+C to exit, --help for client setup).",
        "2",
      ),
    );
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  for (const line of formatStartupDiagnostics(config)) {
    console.error(line);
  }

  const catalog = new CatalogService({
    catalogUrl: config.catalogUrl,
    offline: config.offline,
  });
  const client = new NormaHubClient(config);
  const server = createNormaHubServer({ config, catalog, client });
  const transport = new StdioServerTransport();

  await server.connect(transport);
  logStdioStartupBanner(config);

  const shutdown = async () => {
    await server.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

if (!handleCli(process.argv.slice(2))) {
  main().catch((error: unknown) => {
    console.error(
      `Fatal error starting Norma MCP Server: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
