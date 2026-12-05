import assert from "node:assert/strict";
import net from "node:net";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { CatalogService, findSimilarModelIds, normalizeLivePayload } from "../catalog/index.js";
import { normalizeLiveModel } from "../catalog/normalize.js";
import { NormaHubClient } from "../client/index.js";
import { classifyGatewayError, NormaHubApiError, scrubSecrets } from "../errors.js";
import { createNormaHubServer } from "../server.js";
import { computeCostEstimate } from "../tools/catalog.js";
import { startHttpServer } from "../transport/http.js";
import { buildRawMockCatalogPayload, startMockNormaHubServer } from "./fixture.js";

function mcpHeaders(sid?: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "Mcp-Protocol-Version": "2025-03-26",
    ...(sid ? { "Mcp-Session-Id": sid } : {}),
    ...extra,
  };
}

async function initSession(
  base: string,
  authToken?: string,
): Promise<{ status: number; sid?: string }> {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: mcpHeaders(undefined, authToken ? { Authorization: `Bearer ${authToken}` } : {}),
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "chaos-client", version: "1.0.0" },
      },
    }),
  });
  const sid = res.headers.get("mcp-session-id") ?? undefined;
  await res.text().catch(() => {});
  return { status: res.status, sid };
}

test("Chaos 1: open GET /mcp SSE streams do not starve POST /mcp or DELETE /mcp", async () => {
  const mock = await startMockNormaHubServer();
  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "t1",
    maxSessions: 8,
    maxConcurrentRequests: 2,
    config: mock.makeConfig(),
  });
  const base = `http://127.0.0.1:${running.port}`;
  const sseControllers: AbortController[] = [];

  try {
    const s1 = await initSession(base, "t1");
    const s2 = await initSession(base, "t1");
    assert.equal(s1.status, 200);
    assert.equal(s2.status, 200);
    assert.ok(s1.sid && s2.sid);

    // Open 2 long-lived GET /mcp SSE streams (= maxConcurrentRequests).
    for (const sid of [s1.sid, s2.sid]) {
      const ctrl = new AbortController();
      sseControllers.push(ctrl);
      const sseRes = await fetch(`${base}/mcp`, {
        method: "GET",
        headers: { Accept: "text/event-stream", Authorization: "Bearer t1", "Mcp-Session-Id": sid },
        signal: ctrl.signal,
      });
      assert.equal(sseRes.status, 200);
    }

    // POST /mcp must still succeed instead of hitting 429 deadlock.
    const postRes = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: mcpHeaders(s1.sid, { Authorization: "Bearer t1" }),
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    });
    assert.equal(postRes.status, 200);

    // DELETE /mcp must succeed cleanly too.
    const delRes = await fetch(`${base}/mcp`, {
      method: "DELETE",
      headers: { Authorization: "Bearer t1", "Mcp-Session-Id": s2.sid },
    });
    assert.equal(delRes.status, 200);
  } finally {
    for (const c of sseControllers) c.abort();
    await running.close();
    await mock.close();
  }
});

test("Chaos 2: legacy /sse disconnect race & oversized /messages body never crash server", async () => {
  const mock = await startMockNormaHubServer();
  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "t1",
    enableLegacySse: true,
    maxBodyBytes: 128,
    config: mock.makeConfig(),
  });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    const ctrl = new AbortController();
    const sseRes = await fetch(`${base}/sse`, {
      headers: { Authorization: "Bearer t1" },
      signal: ctrl.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body?.getReader();
    assert.ok(reader);
    const firstChunk = await reader.read();
    const text = new TextDecoder().decode(firstChunk.value);
    const match = /sessionId=([^\s\n]+)/.exec(text);
    assert.ok(match?.[1], `expected sessionId in ${text}`);
    const sid = match[1];

    const bigRes = await fetch(`${base}/messages?sessionId=${encodeURIComponent(sid)}`, {
      method: "POST",
      headers: { Authorization: "Bearer t1", "Content-Type": "application/json" },
      body: JSON.stringify({ data: "x".repeat(300) }),
    });
    assert.equal(bigRes.status, 413);

    // Abort SSE stream abruptly and immediately send POST /messages -> must return 4xx, never crash.
    ctrl.abort();
    await new Promise((r) => setTimeout(r, 20));
    const postAfterDrop = await fetch(`${base}/messages?sessionId=${encodeURIComponent(sid)}`, {
      method: "POST",
      headers: { Authorization: "Bearer t1", "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    assert.ok(postAfterDrop.status >= 400 && postAfterDrop.status < 500);

    // Server remains healthy afterwards.
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
  } finally {
    await running.close();
    await mock.close();
  }
});

test("Chaos 3: CatalogService Caller A abort does not downgrade Caller B or trip cooldown", async () => {
  let releaseFetch!: () => void;
  let calls = 0;
  const fetchMock: typeof fetch = async () => {
    calls += 1;
    await new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    return new Response(JSON.stringify(buildRawMockCatalogPayload()), { status: 200 });
  };

  const service = new CatalogService({
    catalogUrl: "https://api.normahub.cc/api/v1/public/models",
    fetchImpl: fetchMock,
  });

  const ctrlA = new AbortController();
  const pA = service.getCatalog({ signal: ctrlA.signal });
  const pB = service.getCatalog();
  ctrlA.abort(new Error("Caller A cancelled"));

  await assert.rejects(() => pA, /Caller A cancelled/);
  releaseFetch();
  const catalogB = await pB;
  assert.equal(catalogB.source, "live");
  assert.equal(catalogB.warning, undefined);
  assert.equal(calls, 1);
});

test("Chaos 4: Concurrent POST /mcp initialize requests strictly enforce maxSessions", async () => {
  const mock = await startMockNormaHubServer();
  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "t1",
    maxSessions: 2,
    maxConcurrentRequests: 16,
    config: mock.makeConfig(),
  });
  const base = `http://127.0.0.1:${running.port}`;

  try {
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => initSession(base, "t1")));
    const created = outcomes.filter((o) => o.status === 200);
    const rejected = outcomes.filter((o) => o.status === 503);
    assert.equal(created.length, 2);
    assert.equal(rejected.length, 4);
  } finally {
    await running.close();
    await mock.close();
  }
});

test("Chaos 5: Client rejects HTTP 200 null/empty/HTML and falls back /v1/balance HTML to /v1/models", async () => {
  const mock = await startMockNormaHubServer();
  try {
    const cfg = mock.makeConfig();
    const nullClient = new NormaHubClient(cfg, async () => new Response("null", { status: 200 }));
    await assert.rejects(
      () => nullClient.createTextCompletion({ model: "gpt-6.2-sol", prompt: "hi" }),
      (e: unknown) => e instanceof NormaHubApiError && e.code === "invalid_response",
    );

    const emptyClient = new NormaHubClient(cfg, async () => new Response("   ", { status: 200 }));
    await assert.rejects(
      () => emptyClient.createTextCompletion({ model: "gpt-6.2-sol", prompt: "hi" }),
      (e: unknown) => e instanceof NormaHubApiError && e.code === "invalid_response",
    );

    const balanceHtmlFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/balance")) {
        return new Response("<html><body>Login Portal</body></html>", { status: 200 });
      }
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-5-5" }] }), { status: 200 });
    };
    const acct = await new NormaHubClient(cfg, balanceHtmlFetch).getAccountStatus();
    assert.equal(acct.authenticated, true);
    assert.equal(acct.verificationSource, "models_endpoint");
    assert.equal(acct.activeModelsCount, 1);
  } finally {
    await mock.close();
  }
});

test("Chaos 6: Malformed %ZZ resource URI yields InvalidParams (-32602)", async () => {
  const mock = await startMockNormaHubServer();
  const config = mock.makeConfig();
  const catalog = new CatalogService({ catalogUrl: config.catalogUrl });
  const server = createNormaHubServer({ config, catalog, client: new NormaHubClient(config) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "uri-chaos", version: "1.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);

  try {
    await assert.rejects(
      () => client.readResource({ uri: "normahub://models/%ZZ" }),
      (err: unknown) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
    );
  } finally {
    await Promise.all([client.close(), server.close()]);
    await mock.close();
  }
});

test("Chaos 7: Bare IPv6 Host allowed; empty Origin and credentialed Origin rejected (403)", async () => {
  const mock = await startMockNormaHubServer();
  const running = await startHttpServer({
    host: "127.0.0.1",
    port: 0,
    authToken: "t1",
    config: mock.makeConfig(),
  });

  const sendRaw = (rawReq: string): Promise<string> =>
    new Promise((resolve, reject) => {
      const sock = net.createConnection(running.port, "127.0.0.1", () => sock.write(rawReq));
      let raw = "";
      sock.on("data", (d) => {
        raw += d.toString("utf8");
      });
      sock.on("end", () => resolve(raw));
      sock.on("error", reject);
    });

  try {
    const ipv6Raw = await sendRaw("GET /health HTTP/1.1\r\nHost: ::1\r\nConnection: close\r\n\r\n");
    assert.match(ipv6Raw.split("\r\n")[0] ?? "", /200/);

    const emptyOriginRaw = await sendRaw(
      "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: \r\nConnection: close\r\n\r\n",
    );
    assert.match(emptyOriginRaw.split("\r\n")[0] ?? "", /403/);

    const credOriginRaw = await sendRaw(
      "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: http://user:pass@localhost:3000\r\nConnection: close\r\n\r\n",
    );
    assert.match(credOriginRaw.split("\r\n")[0] ?? "", /403/);
    assert.doesNotMatch(credOriginRaw, /Access-Control-Allow-Origin/i);
  } finally {
    await running.close();
    await mock.close();
  }
});

test("Chaos 8: Error scrubbing & Anthropic budget_exceeded + FastAPI detail + Retry-After HTTP-date/0", () => {
  const scrubbed = scrubSecrets(
    "x-api-key: secret_abc Authorization: Bearer tok_xyz sk-proj1234567890abcdef nr_hub_secret999",
  );
  assert.doesNotMatch(scrubbed, /secret_abc|tok_xyz|sk-proj1234567890abcdef|nr_hub_secret999/);

  const anthBudget = classifyGatewayError(
    429,
    JSON.stringify({
      type: "error",
      error: { type: "budget_exceeded", message: "Spend limit reached" },
    }),
    "Too Many Requests",
    "req_1",
    "0",
  );
  assert.equal(anthBudget.code, "budget_exceeded");
  assert.equal(anthBudget.retryable, false);
  assert.equal(anthBudget.retryAfterSec, 0);

  const fastApiErr = classifyGatewayError(
    422,
    JSON.stringify({ detail: [{ loc: ["body", "n"], msg: "must be <= 4" }] }),
    "Unprocessable Entity",
  );
  assert.match(fastApiErr.message, /body\.n: must be <= 4/);

  const htmlErr = classifyGatewayError(
    502,
    "<html><title>502 Proxy</title><body>Down</body></html>",
    "Bad Gateway",
  );
  assert.doesNotMatch(htmlErr.message, /<[^>]+>/);
  assert.match(htmlErr.message, /502 Proxy/);

  const futureDate = new Date(Date.now() + 15_000).toUTCString();
  const dateErr = classifyGatewayError(429, "{}", "Too Many Requests", undefined, futureDate);
  assert.ok((dateErr.retryAfterSec ?? 0) >= 1 && (dateErr.retryAfterSec ?? 99) <= 60);
});

test("Chaos 9: Billable POST timeout does not retry; OpenAI content array & refusal; image validation", async () => {
  const mock = await startMockNormaHubServer();
  try {
    const cfg = mock.makeConfig({ timeoutMs: 30 });
    let timeoutCalls = 0;
    const hangingFetch: typeof fetch = async (_url, init) => {
      timeoutCalls += 1;
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(init.signal?.reason ?? new Error("AbortError")),
          {
            once: true,
          },
        );
      });
    };
    const noRetryClient = new NormaHubClient(cfg, hangingFetch);
    await assert.rejects(
      () => noRetryClient.createTextCompletion({ model: "gpt-6.2-sol", prompt: "test" }),
      (e: unknown) => e instanceof NormaHubApiError && e.status === 504 && e.retryable === false,
    );
    assert.equal(timeoutCalls, 1);

    const multiBlockClient = new NormaHubClient(
      cfg,
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: [
                    { type: "text", text: "Hello " },
                    { type: "text", text: "World" },
                  ],
                },
                finish_reason: "stop",
              },
            ],
          }),
          { status: 200 },
        ),
    );
    const arrRes = await multiBlockClient.createTextCompletion({
      model: "gpt-6.2-sol",
      prompt: "hi",
    });
    assert.equal(arrRes.text, "Hello World");

    const refusalClient = new NormaHubClient(
      cfg,
      async () =>
        new Response(
          JSON.stringify({ choices: [{ message: { content: null, refusal: "Policy decline" } }] }),
          { status: 200 },
        ),
    );
    const refRes = await refusalClient.createTextCompletion({ model: "gpt-6.2-sol", prompt: "hi" });
    assert.match(refRes.text, /Refusal.*Policy decline/);

    // Valid data URI PNG prefix is stripped; bad base64 & empty data array reject explicitly.
    const pngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2eoAAAAASUVORK5CYII=";
    const dataUriClient = new NormaHubClient(
      cfg,
      async () =>
        new Response(JSON.stringify({ data: [{ b64_json: `data:image/png;base64,${pngB64}` }] }), {
          status: 200,
        }),
    );
    const imgRes = await dataUriClient.generateImage({
      model: "gpt-image-2.5-sunburst",
      prompt: "dot",
    });
    assert.equal(imgRes.items[0]?.b64Json, pngB64);
    assert.equal(imgRes.items[0]?.mimeType, "image/png");

    const badImgClient = new NormaHubClient(
      cfg,
      async () =>
        new Response(
          JSON.stringify({ data: [{ b64_json: Buffer.from("not-an-image").toString("base64") }] }),
          {
            status: 200,
          },
        ),
    );
    await assert.rejects(
      () => badImgClient.generateImage({ model: "gpt-image-2.5-sunburst", prompt: "bad" }),
      {
        code: "invalid_image_data",
      },
    );

    const emptyImgClient = new NormaHubClient(
      cfg,
      async () => new Response(JSON.stringify({ data: [] }), { status: 200 }),
    );
    await assert.rejects(
      () => emptyImgClient.generateImage({ model: "gpt-image-2.5-sunburst", prompt: "empty" }),
      {
        code: "empty_image_response",
      },
    );
  } finally {
    await mock.close();
  }
});

test("Chaos 10: Cost accuracy over 1M requests, empty similarity query, /v1/video drop, and review_code fences", async () => {
  const models = normalizeLivePayload(buildRawMockCatalogPayload()).models;
  const sonnet = models.find((m) => m.id === "claude-sonnet-5-5");
  assert.ok(sonnet);
  const cost = computeCostEstimate(sonnet, {
    inputTokens: 10,
    cachedInputTokens: 0,
    outputTokens: 0,
    images: 0,
    requests: 1_000_000,
  });
  const rawPerReq = (10 * (sonnet.pricing.inputPer1M ?? 0)) / 1_000_000;
  const expectedTotal = Math.round(rawPerReq * 1_000_000 * 1_000_000) / 1_000_000;
  assert.equal(cost.totalUsd, expectedTotal);

  assert.deepEqual(findSimilarModelIds(models, "   "), []);
  assert.equal(normalizeLiveModel({ id: "mystery-gen", endpoints: ["/v1/video"] }), null);

  const mock = await startMockNormaHubServer();
  const config = mock.makeConfig();
  const catalog = new CatalogService({ catalogUrl: config.catalogUrl });
  const server = createNormaHubServer({ config, catalog, client: new NormaHubClient(config) });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "prompt-chaos", version: "1.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);

  try {
    const rev = await client.getPrompt({
      name: "review_code",
      arguments: { code: "```js\nconsole.log(1);\n```", language: "ts" },
    });
    const text = (rev.messages[0]?.content as { text: string }).text;
    assert.match(text, /````ts\n```js/);

    await assert.rejects(
      () =>
        client.getPrompt({
          name: "review_code",
          arguments: { code: "x=1", model: "missing-model" },
        }),
      (e: unknown) => e instanceof McpError && e.code === ErrorCode.InvalidParams,
    );
  } finally {
    await Promise.all([client.close(), server.close()]);
    await mock.close();
  }
});
