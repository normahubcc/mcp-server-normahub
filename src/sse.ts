#!/usr/bin/env node
/**
 * Streamable HTTP entry point for Norma MCP Server.
 * Binds loopback 127.0.0.1:3001 by default and requires authentication for remote binding.
 */

import { formatStartupDiagnostics, loadConfig } from "./config.js";
import { type HttpServerOptions, startHttpServer } from "./transport/http.js";
import { VERSION } from "./version.js";

function usage(): string {
  return [
    `Norma MCP HTTP Server ${VERSION} (Streamable HTTP, MCP 2025-11)`,
    "",
    "Usage:",
    "  normahub-mcp-http [options]",
    "",
    "Options:",
    "  --host <host>        Bind address (default HOST env or 127.0.0.1)",
    "  --port <port>        Listen port (default PORT / NORMAHUB_MCP_PORT or 3001)",
    "  --unsafe-no-auth     Allow non-loopback bind without Bearer auth (NOT recommended)",
    "  -V, --version        Print version and exit",
    "  -h, --help           Print this help and exit",
    "",
    "Security & Auth Environment:",
    "  NORMAHUB_API_KEY                 Gateway key (get at https://normahub.cc/dashboard)",
    "  NORMAHUB_MCP_AUTH_TOKEN          Static Bearer token protecting /mcp",
    "  NORMAHUB_MCP_PASSTHROUGH_AUTH=1  Forward caller Bearer token as NORMAHUB_API_KEY",
    "  NORMAHUB_MCP_ALLOWED_HOSTS       Comma-separated allowed Host headers",
    "  NORMAHUB_MCP_ALLOWED_ORIGINS     Comma-separated allowed Origin headers",
    "  NORMAHUB_MCP_ENABLE_LEGACY_SSE=1 Enable deprecated /sse + /messages endpoints",
    "",
    "Example:",
    "  NORMAHUB_API_KEY=nr_hub_... npx -y -p @normahub/mcp-server normahub-mcp-http --port 3001",
    "",
  ].join("\n");
}

function parseCliArgs(argv: readonly string[]): {
  done: boolean;
  options: HttpServerOptions;
} {
  if (argv.includes("--version") || argv.includes("-V")) {
    process.stdout.write(`${VERSION}\n`);
    return { done: true, options: {} };
  }
  if (argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(usage());
    return { done: true, options: {} };
  }

  const options: HttpServerOptions = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--unsafe-no-auth") {
      options.unsafeNoAuth = true;
    } else if (arg === "--host") {
      const next = argv[i + 1];
      if (!next) throw new Error("--host requires a value");
      options.host = next;
      i += 1;
    } else if (arg?.startsWith("--host=")) {
      const hostVal = arg.slice("--host=".length).trim();
      if (!hostVal) throw new Error("--host requires a non-empty value");
      options.host = hostVal;
    } else if (arg === "--port") {
      const next = argv[i + 1];
      const parsed = Number(next);
      if (!next || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error("--port requires a valid TCP port (0..65535)");
      }
      options.port = parsed;
      i += 1;
    } else if (arg?.startsWith("--port=")) {
      const rawPort = arg.slice("--port=".length).trim();
      const parsed = Number(rawPort);
      if (!rawPort || !Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error("--port requires a valid TCP port (0..65535)");
      }
      options.port = parsed;
    } else if (arg) {
      throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  return { done: false, options };
}

function logHttpStartupBanner(host: string, port: number, authMode: string): void {
  const useColor = process.stdout.isTTY && !("NO_COLOR" in process.env);
  const paint = (text: string, code: string): string =>
    useColor ? `\x1b[${code}m${text}\x1b[0m` : text;

  console.log(
    `${paint(`◆ Norma MCP HTTP Server ${VERSION}`, "35;1")} ${paint(`listening on ${host}:${port}`, "2")}`,
  );
  console.log(`  ${paint("Streamable HTTP:", "2")} http://${host}:${port}/mcp`);
  console.log(`  ${paint("Health:", "2")}          http://${host}:${port}/health`);
  console.log(`  ${paint("Auth mode:", "2")}       ${paint(authMode, "36")}`);
  if (useColor) {
    console.log(paint("  Press Ctrl+C to stop.", "2"));
  }
}

async function main(): Promise<void> {
  const { done, options } = parseCliArgs(process.argv.slice(2));
  if (done) return;

  const config = loadConfig();
  const running = await startHttpServer({ ...options, config });

  for (const line of formatStartupDiagnostics(config, {
    skipMissingKeyWarning: running.authMode === "passthrough",
  })) {
    console.error(line);
  }

  logHttpStartupBanner(running.host, running.port, running.authMode);

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`\n${signal} received, closing port ${running.port}...`);
    await running.close().catch(() => {});
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Fatal error starting Norma MCP HTTP Server: ${message}`);
  process.exit(1);
});
