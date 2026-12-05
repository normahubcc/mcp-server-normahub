import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { CatalogService } from "../catalog/index.js";
import { NormaHubClient } from "../client/index.js";
import { createNormaHubServer, TOOL_NAMES } from "../server.js";
import { VERSION } from "../version.js";
import { startMockNormaHubServer } from "./fixture.js";

async function connectPair(apiKey?: string) {
  const mock = await startMockNormaHubServer();
  const config = mock.makeConfig(apiKey !== undefined ? { apiKey } : {});
  const catalog = new CatalogService({ catalogUrl: config.catalogUrl });
  const apiClient = new NormaHubClient(config);
  const server = createNormaHubServer({ config, catalog, client: apiClient });

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "mcp-test-client", version: "1.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  return {
    mock,
    client,
    close: async () => {
      await Promise.all([client.close(), server.close()]);
      await mock.close();
    },
  };
}

test("MCP handshake, tool schemas/annotations, resources, templates, completions, and dynamic prompts", async () => {
  const pair = await connectPair(""); // Keyless client tests status, catalog, templates, prompts
  try {
    const info = pair.client.getServerVersion();
    assert.equal(info?.version, VERSION);

    // 1. Tools + Annotations + OutputSchemas + Strict validation
    const listedTools = await pair.client.listTools();
    assert.equal(listedTools.tools.length, TOOL_NAMES.length);
    for (const expectedName of TOOL_NAMES) {
      const tool = listedTools.tools.find((t) => t.name === expectedName);
      assert.ok(tool, `missing tool ${expectedName}`);
      assert.ok(tool.annotations, `missing annotations on ${expectedName}`);
      assert.ok(tool.outputSchema, `missing outputSchema on ${expectedName}`);
      assert.equal(tool.inputSchema.additionalProperties, false);
    }

    // Strict inputSchema must reject unknown property and non-integer n
    const bogusRes = await pair.client.callTool({
      name: "normahub_list_models",
      arguments: { bogus_arg: true },
    });
    assert.equal(bogusRes.isError, true);
    assert.match(
      (bogusRes.content as Array<{ text: string }>)[0]?.text ?? "",
      /Input validation error/,
    );

    const floatNRes = await pair.client.callTool({
      name: "normahub_generate_image",
      arguments: { prompt: "cat", n: 1.5 },
    });
    assert.equal(floatNRes.isError, true);
    assert.match(
      (floatNRes.content as Array<{ text: string }>)[0]?.text ?? "",
      /Input validation error/,
    );

    // 2. Resources & ResourceTemplate & Keyless normahub://status
    const resources = await pair.client.listResources();
    const uris = resources.resources.map((r) => r.uri);
    assert.ok(uris.includes("normahub://models"));
    assert.ok(uris.includes("normahub://status"));

    const templates = await pair.client.listResourceTemplates();
    assert.equal(templates.resourceTemplates[0]?.uriTemplate, "normahub://models/{id}");

    const statusRes = await pair.client.readResource({ uri: "normahub://status" });
    const statusJson = JSON.parse((statusRes.contents[0] as { text: string }).text);
    assert.equal(statusJson.status, "operational");
    assert.equal(statusJson.apiKeyConfigured, false);
    assert.equal(statusJson.catalogSource, "live");

    const modelRes = await pair.client.readResource({ uri: "normahub://models/claude-opus-5-5" });
    const modelJson = JSON.parse((modelRes.contents[0] as { text: string }).text);
    assert.equal(modelJson.model.id, "claude-opus-5-5");

    await assert.rejects(
      () => pair.client.readResource({ uri: "normahub://models/does-not-exist" }),
      (err: unknown) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
    );

    // 3. Completions (both resource template and prompt)
    const resourceCompletions = await pair.client.complete({
      ref: { type: "ref/resource", uri: "normahub://models/{id}" },
      argument: { name: "id", value: "claude" },
    });
    assert.ok(resourceCompletions.completion.values.includes("claude-opus-5-5"));

    const promptCompletions = await pair.client.complete({
      ref: { type: "ref/prompt", name: "review_code" },
      argument: { name: "model", value: "deep" },
    });
    assert.ok(promptCompletions.completion.values.includes("deepseek-v4.1-flash-1017"));

    // 4. Dynamic Prompts (use live prices, reject missing required args)
    const promptRes = await pair.client.getPrompt({
      name: "cost_optimize_route",
      arguments: { workload: "classifier", monthly_requests: "50000" },
    });
    const promptText = (promptRes.messages[0]?.content as { text: string }).text;
    assert.match(promptText, /deepseek-v4\.1-flash-1017/);
    assert.match(promptText, /0\.04\/\$0\.12/);

    await assert.rejects(
      () => pair.client.getPrompt({ name: "second_opinion", arguments: {} }),
      (err: unknown) => err instanceof McpError && err.code === ErrorCode.InvalidParams,
    );
  } finally {
    await pair.close();
  }
});
