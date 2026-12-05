import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CatalogService } from "../catalog/index.js";
import { NormaHubClient } from "../client/index.js";
import { createNormaHubServer } from "../server.js";
import { startMockNormaHubServer } from "./fixture.js";

async function setupToolsEnv(initial = {}) {
  const mock = await startMockNormaHubServer(initial);
  const config = mock.makeConfig();
  const catalog = new CatalogService({ catalogUrl: config.catalogUrl });
  const apiClient = new NormaHubClient(config);
  const server = createNormaHubServer({ config, catalog, client: apiClient });

  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "tools-test-client", version: "1.0.0" });
  await Promise.all([server.connect(st), client.connect(ct)]);

  return {
    mock,
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
      await mock.close();
    },
  };
}

test("normahub_list_models, normahub_recommend_model, and normahub_estimate_cost work with live pricing", async () => {
  const env = await setupToolsEnv();
  try {
    const listRes = await env.client.callTool({
      name: "normahub_list_models",
      arguments: { category: "image", sort: "price_asc", limit: 10 },
    });
    const listData = listRes.structuredContent as {
      totalMatching: number;
      models: Array<{ id: string }>;
    };
    assert.equal(listData.totalMatching, 2);
    assert.equal(listData.models[0]?.id, "gpt-image-2.5-sunburst");

    const recRes = await env.client.callTool({
      name: "normahub_recommend_model",
      arguments: { task: "fast_cheap", budget: "low", top_k: 2 },
    });
    const recData = recRes.structuredContent as { recommendations: Array<{ id: string }> };
    assert.equal(recData.recommendations.length, 2);
    assert.equal(recData.recommendations[0]?.id, "deepseek-v4.1-flash-1017");

    // Image * requests multiplication fix: $0.04 * 2 images * 5 requests = $0.40
    const imgCostRes = await env.client.callTool({
      name: "normahub_estimate_cost",
      arguments: { model: "gpt-image-2.5-sunburst", images: 2, requests: 5 },
    });
    const imgCost = imgCostRes.structuredContent as { perRequestUsd: number; totalUsd: number };
    assert.equal(imgCost.perRequestUsd, 0.08);
    assert.equal(imgCost.totalUsd, 0.4);

    // Null price must stay null, never $0
    const nullCostRes = await env.client.callTool({
      name: "normahub_estimate_cost",
      arguments: { model: "null-priced-llm", input_tokens: 1000, output_tokens: 500 },
    });
    const nullCost = nullCostRes.structuredContent as { totalUsd: number | null };
    assert.equal(nullCost.totalUsd, null);

    // cached_input_tokens > input_tokens fails cleanly
    const invalidCacheRes = await env.client.callTool({
      name: "normahub_estimate_cost",
      arguments: { model: "claude-sonnet-5-5", input_tokens: 100, cached_input_tokens: 200 },
    });
    assert.equal(invalidCacheRes.isError, true);
  } finally {
    await env.close();
  }
});

test("normahub_prompt_model and normahub_compare_models execute and report progress", async () => {
  const env = await setupToolsEnv();
  try {
    // claude-opus-5-5 routes via /v1/messages automatically
    const opusRes = await env.client.callTool({
      name: "normahub_prompt_model",
      arguments: { model: "claude-opus-5-5", prompt: "Explain MCP" },
    });
    assert.equal(opusRes.isError, undefined);
    const opusData = opusRes.structuredContent as {
      endpoint: string;
      estimatedCostUsd: number;
    };
    assert.equal(opusData.endpoint, "/v1/messages");
    assert.ok(opusData.estimatedCostUsd > 0);

    // Parallel compare with progress updates
    const progressEvents: number[] = [];
    const cmpRes = await env.client.callTool(
      {
        name: "normahub_compare_models",
        arguments: {
          prompt: "Compare caching trade-offs",
          models: ["claude-sonnet-5-5", "claude-opus-5-5", "gpt-6.2-sol"],
        },
      },
      undefined,
      {
        onprogress: (p) => progressEvents.push(p.progress),
      },
    );
    const cmpData = cmpRes.structuredContent as {
      succeededCount: number;
      failedCount: number;
      totalEstimatedCostUsd: number;
      results: Array<{ model: string; ok: boolean }>;
    };
    assert.equal(cmpData.succeededCount, 3);
    assert.equal(cmpData.failedCount, 0);
    assert.ok(cmpData.totalEstimatedCostUsd > 0);
    assert.ok(progressEvents.length >= 2);
  } finally {
    await env.close();
  }
});

test("normahub_generate_image detects PNG/WebP MIME types and handles balance responses safely", async () => {
  const env = await setupToolsEnv({ imageMode: "b64_webp", balanceMode: "200_valid" });
  try {
    const imgRes = await env.client.callTool({
      name: "normahub_generate_image",
      arguments: { prompt: "Minimal geometric icon", n: 2 },
    });
    const contentBlocks = imgRes.content as Array<{ type: string; mimeType?: string }>;
    const imgBlock = contentBlocks.find((b) => b.type === "image");
    assert.equal(imgBlock?.mimeType, "image/webp");

    // Mock returned 1 item even though n=2 was requested -> charge for actual 1 * $0.04 = $0.04
    const imgStruct = imgRes.structuredContent as {
      model: string;
      generatedCount: number;
      estimatedCostUsd: number;
    };
    assert.equal(imgStruct.model, "gpt-image-2.5-sunburst");
    assert.equal(imgStruct.generatedCount, 1);
    assert.equal(imgStruct.estimatedCostUsd, 0.04);

    // Valid numeric balance
    const balOk = await env.client.callTool({ name: "normahub_get_balance", arguments: {} });
    assert.equal((balOk.structuredContent as { balance: number }).balance, 420.5);

    // Non-numeric balance payload NEVER renders "NaN"
    env.mock.state.balanceMode = "200_nan";
    const balNan = await env.client.callTool({ name: "normahub_get_balance", arguments: {} });
    const balContent = balNan.content as Array<{ text: string }>;
    const text = balContent[0]?.text ?? "";
    assert.equal(text.includes("NaN"), false);
  } finally {
    await env.close();
  }
});
