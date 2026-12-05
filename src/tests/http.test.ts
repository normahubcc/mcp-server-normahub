import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { CatalogService } from "../catalog/index.js";
import { createHttpServer, startHttpServer } from "../transport/http.js";
import { startMockNormaHubServer } from "./fixture.js";

test("HTTP transport refuses non-loopback bind without auth or --unsafe-no-auth", () => {
  assert.throws(
    () => createHttpServer({ host: "0.0.0.0", port: 0 }, { NORMAHUB_OFFLINE: "1" }),
    /Refusing to bind NormaHub MCP HTTP server to non-loopback host/,
  );
});

test("HTTP transport enforces Host/Origin DNS-rebinding guards, Bearer auth, RFC 9110 Allow, and 413 body limit", async () => {
  const mock = await startMockNormaHubServer();
  const config = mock.makeConfig();
  const catalog = new CatalogService({ catalogUrl: config.catalogUrl });
  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "secret-mcp-token",
    maxBodyBytes: 256,
    config,
    catalog,
  });

  try {
    const base = `http://127.0.0.1:${running.port}`;

    // /health has no Host reflection
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    const healthText = await health.text();
    const healthJson = JSON.parse(healthText) as {
      endpoints: { streamable_http: string };
      auth_mode: string;
    };
    assert.equal(healthJson.endpoints.streamable_http, "/mcp");
    assert.equal(healthJson.auth_mode, "token");

    // Evil Origin blocked + never ACAO: *
    const evilOrigin = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Origin: "https://evil.attacker.test",
        Authorization: "Bearer secret-mcp-token",
      },
    });
    assert.equal(evilOrigin.status, 403);
    assert.equal(evilOrigin.headers.get("access-control-allow-origin"), null);

    // Spoofed Host blocked with raw socket
    const evilHostStatus = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection(running.port, "127.0.0.1", () => {
        sock.write("GET /health HTTP/1.1\r\nHost: evil.attacker.test\r\nConnection: close\r\n\r\n");
      });
      let raw = "";
      sock.on("data", (d) => {
        raw += d.toString("utf8");
      });
      sock.on("end", () => resolve(raw.split("\r\n")[0] ?? ""));
      sock.on("error", reject);
    });
    assert.match(evilHostStatus, /403/);

    // Missing & invalid Bearer token -> 401
    const noAuth = await fetch(`${base}/mcp`, { method: "POST" });
    assert.equal(noAuth.status, 401);
    assert.match(noAuth.headers.get("www-authenticate") ?? "", /Bearer/);

    const badAuth = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong" },
    });
    assert.equal(badAuth.status, 401);

    // PUT /mcp -> 405 with Allow header
    const badMethod = await fetch(`${base}/mcp`, {
      method: "PUT",
      headers: { Authorization: "Bearer secret-mcp-token" },
    });
    assert.equal(badMethod.status, 405);
    assert.match(badMethod.headers.get("allow") ?? "", /POST/);

    // Oversized body -> 413
    const tooBig = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-mcp-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ data: "a".repeat(500) }),
    });
    assert.equal(tooBig.status, 413);
  } finally {
    await running.close();
    await mock.close();
  }
});

test("HTTP transport runs stateful MCP lifecycle with passthrough auth and closes fast under keep-alive", async () => {
  const mock = await startMockNormaHubServer();
  const config = mock.makeConfig({ apiKey: "" });
  const catalog = new CatalogService({ catalogUrl: config.catalogUrl });
  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    passthroughAuth: true,
    config,
    catalog,
  });

  const keepAliveSocket = net.createConnection(running.port, "127.0.0.1");
  await new Promise<void>((resolve) => keepAliveSocket.once("connect", resolve));
  keepAliveSocket.write(
    "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\n\r\n",
  );

  try {
    const mcpUrl = `http://127.0.0.1:${running.port}/mcp`;
    const commonHeaders = {
      Authorization: `Bearer ${mock.state.authKey}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };

    const initRes = await fetch(mcpUrl, {
      method: "POST",
      headers: commonHeaders,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "http-test", version: "1.0.0" },
        },
      }),
    });
    assert.equal(initRes.status, 200);
    const sid = initRes.headers.get("mcp-session-id");
    assert.ok(sid);
    await initRes.text();

    // Send initialized notification
    const notifRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...commonHeaders, "Mcp-Session-Id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.ok(notifRes.status === 202 || notifRes.status === 200);

    // Session cannot be hijacked by another Bearer key
    const hijackRes = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        ...commonHeaders,
        Authorization: "Bearer another-key",
        "Mcp-Session-Id": sid,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(hijackRes.status, 403);

    // Call paid tool via passthrough Bearer key
    const callRes = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...commonHeaders, "Mcp-Session-Id": sid },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "normahub_prompt_model",
          arguments: { prompt: "Hello passthrough", model: "claude-opus-5-5" },
        },
      }),
    });
    assert.equal(callRes.status, 200);
    const bodyText = await callRes.text();
    assert.match(bodyText, /Anthropic messages answer/);

    // Explicit DELETE closes session and frees slot
    const delRes = await fetch(mcpUrl, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${mock.state.authKey}`, "Mcp-Session-Id": sid },
    });
    assert.equal(delRes.status, 200);

    const afterDel = await fetch(mcpUrl, {
      method: "POST",
      headers: { ...commonHeaders, "Mcp-Session-Id": sid },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    assert.equal(afterDel.status, 404);
  } finally {
    const startClose = Date.now();
    await running.close();
    const elapsedMs = Date.now() - startClose;
    assert.ok(elapsedMs < 2_000, `close() took ${elapsedMs}ms under idle keep-alive socket`);
    keepAliveSocket.destroy();
    await mock.close();
  }
});
