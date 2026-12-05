import assert from "node:assert/strict";
import test from "node:test";
import { normalizeLivePayload } from "../catalog/index.js";
import { NormaHubClient } from "../client/index.js";
import { loadConfig, validateEndpointUrl } from "../config.js";
import { NormaHubApiError } from "../errors.js";
import { buildRawMockCatalogPayload, startMockNormaHubServer } from "./fixture.js";

test("validateEndpointUrl rejects cleartext non-loopback HTTP unless explicitly allowed", () => {
  assert.throws(() => validateEndpointUrl("http://api.example.com/v1", false));
  assert.throws(() => validateEndpointUrl("https://user:secret@api.normahub.cc/v1", false));
  assert.equal(validateEndpointUrl("http://127.0.0.1:8080/v1/", false), "http://127.0.0.1:8080/v1");
  assert.equal(
    validateEndpointUrl("http://api.example.com/v1/", true),
    "http://api.example.com/v1",
  );

  const cfg = loadConfig({ NORMAHUB_BASE_URL: "http://remote.insecure/v1" });
  assert.equal(cfg.baseUrl, "https://api.normahub.cc/v1");
  assert.equal(cfg.warnings.length, 1);
});

test("NormaHubClient routes /v1/messages for messages-only models and /v1/chat/completions with json_mode", async () => {
  const mock = await startMockNormaHubServer();
  try {
    const models = normalizeLivePayload(buildRawMockCatalogPayload()).models;
    const opus = models.find((m) => m.id === "claude-opus-5-5");
    const sonnet = models.find((m) => m.id === "claude-sonnet-5-5");
    assert.ok(opus && sonnet);

    const client = new NormaHubClient(mock.makeConfig());

    const msgRes = await client.createTextCompletion({
      model: opus.id,
      modelMeta: opus,
      prompt: "Say hello",
      jsonMode: true,
    });
    assert.equal(msgRes.endpoint, "/v1/messages");
    assert.match(msgRes.text, /Anthropic messages answer/);
    assert.equal(msgRes.usage.cachedInputTokens, 600);

    const chatRes = await client.createTextCompletion({
      model: sonnet.id,
      modelMeta: sonnet,
      prompt: "Return JSON",
      jsonMode: true,
    });
    assert.equal(chatRes.endpoint, "/v1/chat/completions");
    const lastReq = mock.state.requests[mock.state.requests.length - 1];
    assert.deepEqual(lastReq?.body?.response_format, { type: "json_object" });
  } finally {
    await mock.close();
  }
});

test("NormaHubClient enforces full-body timeout, response size cap, and retry classification", async () => {
  const mock = await startMockNormaHubServer({ chatMode: "slow_body" });
  try {
    const slowClient = new NormaHubClient(mock.makeConfig({ timeoutMs: 120 }));
    await assert.rejects(
      () =>
        slowClient.createTextCompletion({
          model: "claude-sonnet-5-5",
          prompt: "hang mid-body",
        }),
      (err: unknown) => err instanceof NormaHubApiError && err.status === 504,
    );

    mock.state.chatMode = "oversized_body";
    const cappedClient = new NormaHubClient(mock.makeConfig({ maxResponseBytes: 50_000 }));
    await assert.rejects(
      () =>
        cappedClient.createTextCompletion({
          model: "claude-sonnet-5-5",
          prompt: "huge body",
        }),
      (err: unknown) => err instanceof NormaHubApiError && err.code === "response_too_large",
    );

    // budget_exceeded MUST NOT be retried (only 1 request).
    mock.state.requests.length = 0;
    mock.state.chatMode = "budget_exceeded";
    const client = new NormaHubClient(mock.makeConfig());
    await assert.rejects(
      () => client.createTextCompletion({ model: "claude-sonnet-5-5", prompt: "budget" }),
      (err: unknown) =>
        err instanceof NormaHubApiError && err.code === "budget_exceeded" && !err.retryable,
    );
    assert.equal(mock.state.requests.length, 1);

    // rate_limit_exceeded MUST be retried and succeed.
    mock.state.requests.length = 0;
    mock.state.chatMode = "rate_limit_once";
    mock.state.chatRateLimitRemaining = 1;
    const recovered = await client.createTextCompletion({
      model: "claude-sonnet-5-5",
      prompt: "retry me",
    });
    assert.match(recovered.text, /Mock answer/);
    assert.equal(mock.state.requests.length, 2);
  } finally {
    await mock.close();
  }
});

test("NormaHubClient supports keyless getGatewayStatus and authenticated 404 balance fallback", async () => {
  const mock = await startMockNormaHubServer({ balanceMode: "404_fallback" });
  try {
    const keylessClient = new NormaHubClient(mock.makeConfig({ apiKey: "" }));
    const gw = await keylessClient.getGatewayStatus();
    assert.equal(gw.status, "operational");
    assert.equal(gw.apiKeyConfigured, false);
    assert.equal("audio" in gw.endpoints, false);

    const validClient = new NormaHubClient(mock.makeConfig());
    const acct = await validClient.getAccountStatus();
    assert.equal(acct.authenticated, true);
    assert.equal(acct.verificationSource, "models_endpoint");

    const invalidClient = new NormaHubClient(mock.makeConfig({ apiKey: "nr_hub_wrong" }));
    await assert.rejects(
      () => invalidClient.getAccountStatus(),
      (err: unknown) => err instanceof NormaHubApiError && err.status === 401,
    );
  } finally {
    await mock.close();
  }
});
