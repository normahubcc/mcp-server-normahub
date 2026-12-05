import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import http from "node:http";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CatalogService } from "../catalog/index.js";
import { NormaHubClient } from "../client/index.js";
import { isLoopbackHostname, loadConfig, type NormaHubConfig } from "../config.js";
import { scrubSecrets } from "../errors.js";
import { createNormaHubServer, SERVER_INFO } from "../server.js";
import { VERSION } from "../version.js";

const DEFAULT_PORT = 3001;
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_MAX_SESSIONS = 64;
const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
const DEFAULT_MAX_CONCURRENT = 32;
const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const SSE_KEEPALIVE_MS = 25_000;

export interface HttpServerOptions {
  port?: number;
  host?: string;
  authToken?: string;
  passthroughAuth?: boolean;
  unsafeNoAuth?: boolean;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  maxSessions?: number;
  sessionTtlMs?: number;
  maxConcurrentRequests?: number;
  maxBodyBytes?: number;
  enableLegacySse?: boolean;
  config?: NormaHubConfig;
  catalog?: CatalogService;
  fetchImpl?: typeof fetch;
}

export interface RunningHttpServer {
  server: http.Server;
  host: string;
  port: number;
  authMode: "token" | "passthrough" | "none";
  close: () => Promise<void>;
}

interface StreamableSession {
  server: McpServer;
  transport: StreamableHTTPServerTransport;
  lastSeen: number;
  authHash?: string;
}

interface LegacySseSession {
  server: McpServer;
  transport: SSEServerTransport;
  keepAlive: NodeJS.Timeout;
  lastSeen: number;
  authHash?: string;
}

function parseBoolEnv(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function parseCsvEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseIntEnv(
  raw: string | undefined,
  fallback: number,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

function sha256Buffer(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  return timingSafeEqual(sha256Buffer(provided), sha256Buffer(expected));
}

function extractBearerToken(header: string | string[] | undefined): string | undefined {
  if (typeof header !== "string") return undefined;
  const match = header.trim().match(/^Bearer\s+(\S+)$/i);
  return match?.[1];
}

function normalizeHostname(raw: string): string {
  return raw
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
}

function extractHostnameFromHostHeader(hostHeader: string | string[] | undefined): string | null {
  if (typeof hostHeader !== "string") return null;
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("[")) {
    const closingIdx = trimmed.indexOf("]");
    if (closingIdx === -1) return null;
    const remainder = trimmed.slice(closingIdx + 1);
    if (remainder && !/^:\d+$/.test(remainder)) return null;
    return trimmed.slice(1, closingIdx).toLowerCase();
  }

  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon !== lastColon) {
    // Unbracketed IPv6 literal such as "::1" or "0:0:0:0:0:0:0:1".
    return trimmed.toLowerCase();
  }
  if (lastColon !== -1) {
    const afterColon = trimmed.slice(lastColon + 1);
    if (!/^\d+$/.test(afterColon)) {
      return null;
    }
    return trimmed.slice(0, lastColon).toLowerCase();
  }

  return trimmed.toLowerCase();
}

function jsonResponse(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
    ...extraHeaders,
  });
  res.end(payload);
}

function rpcErrorResponse(
  res: http.ServerResponse,
  status: number,
  code: number,
  message: string,
  extraHeaders: Record<string, string> = {},
): void {
  jsonResponse(res, status, { jsonrpc: "2.0", error: { code, message }, id: null }, extraHeaders);
}

function buildAllowedHostSet(
  bindHost: string,
  explicitHosts: readonly string[],
): {
  allowAny: boolean;
  hosts: Set<string>;
} {
  if (explicitHosts.includes("*")) {
    return { allowAny: true, hosts: new Set() };
  }

  const hosts = new Set<string>(["localhost", "127.0.0.1", "::1", "0:0:0:0:0:0:0:1"]);
  const normalizedBind = normalizeHostname(bindHost);
  if (normalizedBind && normalizedBind !== "0.0.0.0" && normalizedBind !== "::") {
    hosts.add(normalizedBind);
  }
  for (const h of explicitHosts) {
    const cleaned = extractHostnameFromHostHeader(h) ?? normalizeHostname(h);
    if (cleaned) hosts.add(cleaned);
  }
  return { allowAny: false, hosts };
}

function isOriginAllowed(originHeader: string, explicitOrigins: readonly string[]): boolean {
  if (!originHeader || originHeader.endsWith("/")) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(originHeader);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.origin.toLowerCase() !== originHeader.toLowerCase()
  ) {
    return false;
  }

  if (explicitOrigins.length > 0) {
    return explicitOrigins.some((allowed) => {
      try {
        return new URL(allowed).origin.toLowerCase() === parsed.origin.toLowerCase();
      } catch {
        return normalizeHostname(allowed) === normalizeHostname(parsed.hostname);
      }
    });
  }

  return isLoopbackHostname(parsed.hostname);
}

export function createHttpServer(
  options: HttpServerOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): {
  server: http.Server;
  host: string;
  authMode: "token" | "passthrough" | "none";
  listen: (port?: number, host?: string) => Promise<RunningHttpServer>;
} {
  const host = options.host ?? (env.HOST?.trim() || DEFAULT_HOST);
  const authToken = options.authToken ?? (env.NORMAHUB_MCP_AUTH_TOKEN?.trim() || undefined);
  const passthroughAuth =
    options.passthroughAuth ?? parseBoolEnv(env.NORMAHUB_MCP_PASSTHROUGH_AUTH);
  const unsafeNoAuth = options.unsafeNoAuth ?? parseBoolEnv(env.NORMAHUB_MCP_UNSAFE_NO_AUTH);
  const authMode: "token" | "passthrough" | "none" = authToken
    ? "token"
    : passthroughAuth
      ? "passthrough"
      : "none";

  if (!isLoopbackHostname(host) && authMode === "none" && !unsafeNoAuth) {
    throw new Error(
      `Refusing to bind NormaHub MCP HTTP server to non-loopback host "${host}" without authentication. Configure NORMAHUB_MCP_AUTH_TOKEN, NORMAHUB_MCP_PASSTHROUGH_AUTH=1, or pass --unsafe-no-auth intentionally.`,
    );
  }

  const allowedHostsConfig = buildAllowedHostSet(
    host,
    options.allowedHosts ?? parseCsvEnv(env.NORMAHUB_MCP_ALLOWED_HOSTS),
  );
  const allowedOrigins = options.allowedOrigins ?? parseCsvEnv(env.NORMAHUB_MCP_ALLOWED_ORIGINS);
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  const sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
  const maxConcurrentRequests = options.maxConcurrentRequests ?? DEFAULT_MAX_CONCURRENT;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const enableLegacySse =
    options.enableLegacySse ?? parseBoolEnv(env.NORMAHUB_MCP_ENABLE_LEGACY_SSE);

  const config = options.config ?? loadConfig(env);
  const catalog =
    options.catalog ??
    new CatalogService({
      catalogUrl: config.catalogUrl,
      offline: config.offline,
      fetchImpl: options.fetchImpl,
    });
  const baseClient = new NormaHubClient(config, options.fetchImpl);

  const streamableSessions = new Map<string, StreamableSession>();
  const legacySessions = new Map<string, LegacySseSession>();
  const startedAt = Date.now();
  let activeRequests = 0;
  let activeSseStreams = 0;
  let pendingSessions = 0;

  async function readBoundedJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBodyBytes) {
        throw new Error(`BODY_TOO_LARGE:${maxBodyBytes}`);
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) {
      throw new Error("EMPTY_BODY");
    }
    return JSON.parse(raw) as unknown;
  }

  async function closeStreamableSession(sid: string): Promise<void> {
    const entry = streamableSessions.get(sid);
    if (!entry) return;
    streamableSessions.delete(sid);
    await entry.transport.close().catch(() => {});
    await entry.server.close().catch(() => {});
  }

  async function closeLegacySession(sid: string): Promise<void> {
    const entry = legacySessions.get(sid);
    if (!entry) return;
    legacySessions.delete(sid);
    clearInterval(entry.keepAlive);
    await entry.transport.close().catch(() => {});
    await entry.server.close().catch(() => {});
  }

  function sweepExpiredSessions(): void {
    const cutoff = Date.now() - sessionTtlMs;
    for (const [sid, session] of streamableSessions.entries()) {
      if (session.lastSeen < cutoff) {
        void closeStreamableSession(sid);
      }
    }
    for (const [sid, session] of legacySessions.entries()) {
      if (session.lastSeen < cutoff) {
        void closeLegacySession(sid);
      }
    }
  }

  const sweepTimer = setInterval(
    sweepExpiredSessions,
    Math.min(60_000, Math.max(5_000, sessionTtlMs / 2)),
  );
  sweepTimer.unref();

  function authenticateRequest(
    req: http.IncomingMessage,
  ):
    | { ok: true; bearer?: string; authHash?: string }
    | { ok: false; status: number; message: string } {
    if (authMode === "none") {
      return { ok: true };
    }
    const token = extractBearerToken(req.headers.authorization);
    if (!token) {
      return { ok: false, status: 401, message: "Missing Authorization: Bearer token." };
    }
    if (authMode === "token") {
      if (!authToken || !constantTimeTokenMatch(token, authToken)) {
        return { ok: false, status: 401, message: "Invalid Bearer token." };
      }
      return { ok: true };
    }
    return {
      ok: true,
      bearer: token,
      authHash: sha256Hex(token),
    };
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");

    // 1. Strict Host header check (DNS rebinding mitigation)
    if (!allowedHostsConfig.allowAny) {
      const hostName = extractHostnameFromHostHeader(req.headers.host);
      if (!hostName || !allowedHostsConfig.hosts.has(hostName)) {
        jsonResponse(res, 403, { error: "Forbidden Host header" });
        return;
      }
    }

    // 2. Strict Origin validation + scoped CORS (rejects empty/credentialed Origin; never ACAO: *)
    const hasOriginHeader = "origin" in req.headers;
    const originHeader = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (hasOriginHeader) {
      if (!originHeader || !isOriginAllowed(originHeader, allowedOrigins)) {
        jsonResponse(res, 403, { error: "Forbidden Origin header" });
        return;
      }
      res.setHeader("Access-Control-Allow-Origin", originHeader);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
      );
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    let pathname: string;
    let searchParams: URLSearchParams;
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      pathname = url.pathname;
      searchParams = url.searchParams;
    } catch {
      jsonResponse(res, 400, { error: "Malformed request URL" });
      return;
    }

    // 3. Health probe (unauthenticated for container orchestrators, zero Host reflection)
    if (req.method === "GET" && (pathname === "/" || pathname === "/health")) {
      const endpoints: Record<string, string> = {
        streamable_http: "/mcp",
        health: "/health",
      };
      if (enableLegacySse) {
        endpoints.legacy_sse = "/sse";
        endpoints.legacy_messages = "/messages";
      }
      jsonResponse(res, 200, {
        status: "operational",
        server: SERVER_INFO.name,
        version: VERSION,
        tools: SERVER_INFO.tools,
        uptime_seconds: Math.round((Date.now() - startedAt) / 1000),
        active_sessions: streamableSessions.size + legacySessions.size,
        max_sessions: maxSessions,
        auth_mode: authMode,
        endpoints,
      });
      return;
    }

    // 4. Streamable HTTP transport (/mcp)
    if (pathname === "/mcp") {
      if (req.method !== "GET" && req.method !== "POST" && req.method !== "DELETE") {
        rpcErrorResponse(
          res,
          405,
          -32000,
          "Method not allowed on /mcp. Allowed methods: GET, POST, DELETE.",
          { Allow: "GET, POST, DELETE, OPTIONS" },
        );
        return;
      }

      const authResult = authenticateRequest(req);
      if (!authResult.ok) {
        rpcErrorResponse(res, authResult.status, -32000, authResult.message, {
          "WWW-Authenticate": 'Bearer realm="normahub-mcp"',
        });
        return;
      }

      const rawSessionHeader = req.headers["mcp-session-id"];
      if (Array.isArray(rawSessionHeader)) {
        rpcErrorResponse(res, 400, -32600, "Multiple Mcp-Session-Id headers are not allowed.");
        return;
      }
      const sessionId = rawSessionHeader?.trim() || undefined;

      if (req.method === "POST") {
        const contentLengthHeader = req.headers["content-length"];
        if (typeof contentLengthHeader === "string") {
          const declaredLength = Number(contentLengthHeader);
          if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
            rpcErrorResponse(
              res,
              413,
              -32000,
              `Request body exceeds maximum size of ${maxBodyBytes} bytes.`,
            );
            return;
          }
        }
      }

      if (req.method === "GET") {
        if (!sessionId) {
          rpcErrorResponse(
            res,
            400,
            -32000,
            "Missing Mcp-Session-Id header. Start a session with POST /mcp initialize.",
          );
          return;
        }
        const existing = streamableSessions.get(sessionId);
        if (!existing) {
          rpcErrorResponse(res, 404, -32000, "Session not found or expired.");
          return;
        }
        if (authMode === "passthrough" && existing.authHash !== authResult.authHash) {
          rpcErrorResponse(
            res,
            403,
            -32000,
            "Forbidden: session is bound to a different Bearer credential.",
          );
          return;
        }
        if (activeSseStreams >= maxSessions) {
          rpcErrorResponse(res, 429, -32000, "Server busy: max active SSE streams exceeded.");
          return;
        }
        existing.lastSeen = Date.now();
        activeSseStreams += 1;
        try {
          await existing.transport.handleRequest(req, res);
        } catch (error) {
          console.error(
            scrubSecrets(
              `[NormaHub MCP HTTP] Error on GET /mcp: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          if (!res.headersSent) {
            rpcErrorResponse(res, 500, -32603, "Internal server error.");
          }
        } finally {
          activeSseStreams -= 1;
        }
        return;
      }

      if (req.method === "DELETE") {
        if (!sessionId) {
          rpcErrorResponse(
            res,
            400,
            -32000,
            "Missing Mcp-Session-Id header. Start a session with POST /mcp initialize.",
          );
          return;
        }
        const existing = streamableSessions.get(sessionId);
        if (!existing) {
          rpcErrorResponse(res, 404, -32000, "Session not found or expired.");
          return;
        }
        if (authMode === "passthrough" && existing.authHash !== authResult.authHash) {
          rpcErrorResponse(
            res,
            403,
            -32000,
            "Forbidden: session is bound to a different Bearer credential.",
          );
          return;
        }
        existing.lastSeen = Date.now();
        try {
          await existing.transport.handleRequest(req, res);
        } catch (error) {
          console.error(
            scrubSecrets(
              `[NormaHub MCP HTTP] Error on DELETE /mcp: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          if (!res.headersSent) {
            rpcErrorResponse(res, 500, -32603, "Internal server error.");
          }
        }
        return;
      }

      if (activeRequests >= maxConcurrentRequests) {
        rpcErrorResponse(res, 429, -32000, "Server busy: max concurrent requests exceeded.");
        return;
      }

      activeRequests += 1;
      try {
        if (sessionId) {
          const existing = streamableSessions.get(sessionId);
          if (!existing) {
            rpcErrorResponse(res, 404, -32000, "Session not found or expired.");
            return;
          }
          if (authMode === "passthrough" && existing.authHash !== authResult.authHash) {
            rpcErrorResponse(
              res,
              403,
              -32000,
              "Forbidden: session is bound to a different Bearer credential.",
            );
            return;
          }
          existing.lastSeen = Date.now();
          await existing.transport.handleRequest(req, res);
          return;
        }

        sweepExpiredSessions();
        if (streamableSessions.size + legacySessions.size + pendingSessions >= maxSessions) {
          rpcErrorResponse(
            res,
            503,
            -32000,
            `Maximum active MCP sessions reached (${maxSessions}).`,
          );
          return;
        }

        pendingSessions += 1;
        try {
          const sessionClient =
            authMode === "passthrough" && authResult.bearer
              ? baseClient.withApiKey(authResult.bearer)
              : baseClient;
          const mcpServer = createNormaHubServer({
            config,
            catalog,
            client: sessionClient,
          });

          let sessionCreated = false;
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            maxRequestBodySize: maxBodyBytes,
            onsessioninitialized: (newSid) => {
              sessionCreated = true;
              streamableSessions.set(newSid, {
                server: mcpServer,
                transport,
                lastSeen: Date.now(),
                authHash: authResult.authHash,
              });
            },
            onsessionclosed: async (closedSid) => {
              streamableSessions.delete(closedSid);
              await mcpServer.close().catch(() => {});
            },
          });

          transport.onclose = () => {
            if (transport.sessionId) {
              streamableSessions.delete(transport.sessionId);
            }
            void mcpServer.close().catch(() => {});
          };

          await mcpServer.connect(transport);
          await transport.handleRequest(req, res);

          if (!sessionCreated && !transport.sessionId) {
            await transport.close().catch(() => {});
            await mcpServer.close().catch(() => {});
          }
        } finally {
          pendingSessions -= 1;
        }
      } catch (error) {
        console.error(
          scrubSecrets(
            `[NormaHub MCP HTTP] Error on /mcp: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        if (!res.headersSent) {
          rpcErrorResponse(res, 500, -32603, "Internal server error.");
        }
      } finally {
        activeRequests -= 1;
      }
      return;
    }

    // 5. Optional legacy HTTP+SSE transport (disabled unless explicitly opted in)
    if (enableLegacySse && req.method === "GET" && pathname === "/sse") {
      const authResult = authenticateRequest(req);
      if (!authResult.ok) {
        rpcErrorResponse(res, authResult.status, -32000, authResult.message, {
          "WWW-Authenticate": 'Bearer realm="normahub-mcp"',
        });
        return;
      }

      sweepExpiredSessions();
      if (
        streamableSessions.size + legacySessions.size + pendingSessions >= maxSessions ||
        activeSseStreams >= maxSessions
      ) {
        jsonResponse(res, 503, { error: `Too many active sessions (max ${maxSessions})` });
        return;
      }

      pendingSessions += 1;
      activeSseStreams += 1;
      let streamReleased = false;
      const releaseSseStream = () => {
        if (!streamReleased) {
          streamReleased = true;
          activeSseStreams -= 1;
        }
      };

      const transport = new SSEServerTransport("/messages", res);
      const sessionClient =
        authMode === "passthrough" && authResult.bearer
          ? baseClient.withApiKey(authResult.bearer)
          : baseClient;
      const mcpServer = createNormaHubServer({
        config,
        catalog,
        client: sessionClient,
      });

      const keepAlive = setInterval(() => {
        if (res.writableEnded || res.destroyed) {
          void closeLegacySession(transport.sessionId);
          return;
        }
        try {
          res.write(": keepalive\n\n");
        } catch {
          void closeLegacySession(transport.sessionId);
        }
      }, SSE_KEEPALIVE_MS);
      keepAlive.unref();

      res.on("close", () => {
        releaseSseStream();
        void closeLegacySession(transport.sessionId);
      });

      try {
        await mcpServer.connect(transport);
        legacySessions.set(transport.sessionId, {
          server: mcpServer,
          transport,
          keepAlive,
          lastSeen: Date.now(),
          authHash: authResult.authHash,
        });
      } catch (error) {
        clearInterval(keepAlive);
        releaseSseStream();
        await transport.close().catch(() => {});
        await mcpServer.close().catch(() => {});
        console.error(
          scrubSecrets(
            `[NormaHub MCP HTTP] Error on GET /sse: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        if (!res.headersSent) {
          jsonResponse(res, 500, { error: "Failed to initialize legacy SSE session." });
        }
      } finally {
        pendingSessions -= 1;
      }
      return;
    }

    if (enableLegacySse && req.method === "POST" && pathname === "/messages") {
      const authResult = authenticateRequest(req);
      if (!authResult.ok) {
        rpcErrorResponse(res, authResult.status, -32000, authResult.message, {
          "WWW-Authenticate": 'Bearer realm="normahub-mcp"',
        });
        return;
      }

      if (activeRequests >= maxConcurrentRequests) {
        rpcErrorResponse(res, 429, -32000, "Server busy: max concurrent requests exceeded.");
        return;
      }

      const contentLengthHeader = req.headers["content-length"];
      if (typeof contentLengthHeader === "string") {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > maxBodyBytes) {
          jsonResponse(res, 413, {
            error: `Request body exceeds maximum size of ${maxBodyBytes} bytes.`,
          });
          return;
        }
      }

      const sid = searchParams.get("sessionId");
      if (!sid) {
        jsonResponse(res, 400, { error: "Missing sessionId query parameter" });
        return;
      }
      const entry = legacySessions.get(sid);
      if (!entry) {
        jsonResponse(res, 404, { error: `Unknown SSE session: ${sid}` });
        return;
      }
      if (authMode === "passthrough" && entry.authHash !== authResult.authHash) {
        jsonResponse(res, 403, { error: "Forbidden: session belongs to a different credential" });
        return;
      }

      activeRequests += 1;
      try {
        const parsedBody = await readBoundedJsonBody(req);
        entry.lastSeen = Date.now();
        await entry.transport.handlePostMessage(req, res, parsedBody);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.startsWith("BODY_TOO_LARGE:")) {
          if (!res.headersSent) {
            jsonResponse(res, 413, {
              error: `Request body exceeds maximum size of ${maxBodyBytes} bytes.`,
            });
          }
          return;
        }
        if (msg === "EMPTY_BODY" || error instanceof SyntaxError) {
          if (!res.headersSent) {
            jsonResponse(res, 400, { error: "Malformed or empty JSON body" });
          }
          return;
        }
        console.error(scrubSecrets(`[NormaHub MCP HTTP] Error on POST /messages: ${msg}`));
        if (!res.headersSent) {
          jsonResponse(res, 400, { error: "Failed to handle legacy SSE message." });
        }
      } finally {
        activeRequests -= 1;
      }
      return;
    }

    jsonResponse(res, 404, { error: "Not found", endpoints: ["/mcp", "/health"] });
  });

  async function close(): Promise<void> {
    clearInterval(sweepTimer);
    await Promise.all([
      ...[...streamableSessions.keys()].map((sid) => closeStreamableSession(sid)),
      ...[...legacySessions.keys()].map((sid) => closeLegacySession(sid)),
    ]);
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  return {
    server,
    host,
    authMode,
    listen: async (listenPort?: number, listenHost?: string): Promise<RunningHttpServer> => {
      const targetHost = listenHost ?? host;
      const targetPort =
        listenPort ?? parseIntEnv(env.PORT ?? env.NORMAHUB_MCP_PORT, DEFAULT_PORT, 65535);

      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => reject(error);
        server.once("error", onError);
        server.listen(targetPort, targetHost, () => {
          server.removeListener("error", onError);
          resolve();
        });
      });

      const address = server.address();
      const boundPort = typeof address === "object" && address ? address.port : targetPort;

      return {
        server,
        host: targetHost,
        port: boundPort,
        authMode,
        close,
      };
    },
  };
}

export async function startHttpServer(
  options: HttpServerOptions = {},
  env: NodeJS.ProcessEnv = process.env,
): Promise<RunningHttpServer> {
  const created = createHttpServer(options, env);
  return created.listen(options.port, options.host);
}
