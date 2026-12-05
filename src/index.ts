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
    `NormaHub MCP Server ${VERSION}`,
    "",
    "Usage:",
    "  normahub-mcp                 start the stdio MCP server",
    "  normahub-mcp --version       print the version",
    "  normahub-mcp --help          print this help",
    "",
    "Environment:",
    "  NORMAHUB_API_KEY             required for chat, comparison, image, and balance tools",
    "  NORMAHUB_BASE_URL            default https://api.normahub.cc/v1",
    "  NORMAHUB_CATALOG_URL         default https://api.normahub.cc/api/v1/public/models",
    "  NORMAHUB_DEFAULT_MODEL       default claude-sonnet-5-5",
    "  NORMAHUB_DEFAULT_IMAGE_MODEL optional override for default image generation model",
    "  NORMAHUB_TIMEOUT_MS          request timeout in ms (default 120000)",
    "  NORMAHUB_OFFLINE             set to 1 to skip live catalog fetches and use snapshot",
    "",
    "HTTP transport is served by normahub-mcp-http (loopback 127.0.0.1:3001 by default).",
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
  console.error(`NormaHub MCP Server ${VERSION} ready on stdio.`);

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
      `Fatal error starting NormaHub MCP Server: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  });
}
