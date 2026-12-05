import http from "node:http";
import type { NormaHubConfig } from "../config.js";

export interface RecordedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body?: Record<string, unknown>;
}

export interface MockGatewayState {
  authKey: string;
  catalogMode: "ok" | "http500" | "slow";
  chatMode: "ok" | "budget_exceeded" | "rate_limit_once" | "slow_body" | "oversized_body";
  balanceMode: "200_valid" | "200_nan" | "404_fallback" | "slow";
  imageMode: "url" | "b64_png" | "b64_webp";
  chatRateLimitRemaining: number;
  requests: RecordedRequest[];
}

// Minimal valid 1x1 PNG header/bytes for magic-byte MIME detection test.
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2eoAAAAASUVORK5CYII=";
// Minimal RIFF...WEBP header prefix for WebP magic-byte MIME detection test.
const SAMPLE_WEBP_BASE64 = Buffer.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]).toString("base64");

export function buildRawMockCatalogPayload(): Record<string, unknown> {
  return {
    updated_at: "2026-12-05T18:00:00Z",
    models: [
      {
        id: "claude-opus-5-5",
        display_name: "Claude Opus 5.5",
        provider_display_name: "Anthropic",
        owned_by: "normahub",
        endpoints: ["/v1/messages"],
        capabilities: {
          tools: true,
          openai: true,
          anthropic: true,
          reasoning: true,
          streaming: true,
          vision: false,
        },
        context_window: 1_000_000,
        max_output_tokens: 1_000_000,
        pricing: {
          currency: "USD",
          input_price_per_million: "0.3999000000",
          output_price_per_million: "1.4900000000",
          input_price_per_million_cached: "0.0800000000",
          output_price_per_million_cached: "0.3000000000",
          cache_percent: "0.00",
          image_price: "0E-10",
        },
      },
      {
        id: "claude-sonnet-5-5",
        display_name: "Claude Sonnet 5.5",
        provider_display_name: "Anthropic",
        owned_by: "normahub",
        endpoints: ["/v1/responses", "/v1/chat/completions", "/v1/messages"],
        capabilities: { tools: true, reasoning: true, openai: true, anthropic: true },
        context_window: 1_000_000,
        max_output_tokens: 128_000,
        pricing: {
          currency: "USD",
          input_price_per_million: "0.1600000000",
          output_price_per_million: "0.7000000000",
          input_price_per_million_cached: "0.0400000000",
          output_price_per_million_cached: "0.1000000000",
          cache_percent: "0.00",
          image_price: "0E-10",
        },
      },
      {
        id: "deepseek-v4.1-flash-1017",
        display_name: null,
        provider_display_name: "Deepseek",
        owned_by: "normahub",
        endpoints: ["/v1/responses", "/v1/chat/completions"],
        capabilities: { tools: true, reasoning: false },
        context_window: 128_000,
        max_output_tokens: 32_000,
        pricing: {
          currency: "USD",
          input_price_per_million: "0.0400000000",
          output_price_per_million: "0.1200000000",
          input_price_per_million_cached: "0.0060000000",
          output_price_per_million_cached: null,
          cache_percent: "0.00",
          image_price: "0E-10",
        },
      },
      {
        id: "gemini-4-carbon",
        display_name: null,
        provider_display_name: null,
        owned_by: "normahub",
        endpoints: ["/v1/responses", "/v1/chat/completions"],
        capabilities: { tools: true, reasoning: true },
        context_window: 353_000,
        max_output_tokens: 100_000,
        pricing: {
          currency: "USD",
          input_price_per_million: "0.4900000000",
          output_price_per_million: "1.7500000000",
          input_price_per_million_cached: "0.0500000000",
          output_price_per_million_cached: "0.3000000000",
          cache_percent: "25.00",
          image_price: "0E-10",
        },
      },
      {
        id: "gpt-6.2-sol",
        display_name: "GPT 6.2 Sol",
        provider_display_name: "OpenAI",
        owned_by: "normahub",
        endpoints: ["/v1/responses", "/v1/chat/completions"],
        capabilities: { tools: true, reasoning: true },
        context_window: 400_000,
        max_output_tokens: 128_000,
        pricing: {
          currency: "USD",
          input_price_per_million: "0.2500000000",
          output_price_per_million: "0.9900000000",
          input_price_per_million_cached: "0.0150000000",
          output_price_per_million_cached: null,
          cache_percent: "75.00",
          image_price: "0E-10",
        },
      },
      {
        id: "null-priced-llm",
        display_name: "Null Priced LLM",
        provider_display_name: "NormaHub",
        endpoints: ["/v1/chat/completions"],
        capabilities: { tools: false },
        context_window: 32_000,
        max_output_tokens: 8_000,
        pricing: {
          currency: "USD",
          input_price_per_million: "0E-10",
          output_price_per_million: "0E-10",
          input_price_per_million_cached: "0E-10",
          image_price: "0E-10",
        },
      },
      {
        id: "gpt-image-2.5-sunburst",
        display_name: null,
        provider_display_name: "OpenAI",
        endpoints: ["/v1/responses", "/v1/chat/completions", "/v1/images/generations"],
        capabilities: { openai: true },
        context_window: null,
        max_output_tokens: null,
        pricing: {
          currency: "USD",
          input_price_per_million: "0E-10",
          output_price_per_million: "0E-10",
          input_price_per_million_cached: "0E-10",
          image_price: "0.0400000000",
        },
      },
      {
        id: "grok-imagine-image",
        display_name: null,
        provider_display_name: "xAI",
        endpoints: ["/v1/responses", "/v1/chat/completions", "/v1/images/generations", "/v1/video"],
        capabilities: { openai: true },
        context_window: null,
        max_output_tokens: null,
        pricing: {
          currency: "USD",
          input_price_per_million: "0E-10",
          output_price_per_million: "0E-10",
          input_price_per_million_cached: "0E-10",
          image_price: "0.0500000000",
        },
      },
      {
        id: "grok-imagine-video",
        display_name: null,
        provider_display_name: "xAI",
        endpoints: ["/v1/videos"],
        capabilities: {},
        context_window: null,
        max_output_tokens: null,
        pricing: {
          currency: "USD",
          video_price_720p_per_sec: "0.10",
        },
      },
    ],
  };
}

export async function startMockNormaHubServer(initial: Partial<MockGatewayState> = {}): Promise<{
  baseUrl: string;
  catalogUrl: string;
  origin: string;
  state: MockGatewayState;
  makeConfig: (overrides?: Partial<NormaHubConfig>) => NormaHubConfig;
  close: () => Promise<void>;
}> {
  const state: MockGatewayState = {
    authKey: initial.authKey ?? "nr_hub_valid_test_key",
    catalogMode: initial.catalogMode ?? "ok",
    chatMode: initial.chatMode ?? "ok",
    balanceMode: initial.balanceMode ?? "200_valid",
    imageMode: initial.imageMode ?? "url",
    chatRateLimitRemaining: initial.chatRateLimitRemaining ?? 0,
    requests: [],
  };

  const timers = new Set<NodeJS.Timeout>();

  const server = http.createServer(async (req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let bodyJson: Record<string, unknown> | undefined;
    if (rawBody.trim()) {
      try {
        bodyJson = JSON.parse(rawBody) as Record<string, unknown>;
      } catch {
        bodyJson = undefined;
      }
    }

    state.requests.push({
      method: req.method ?? "GET",
      path: pathname,
      headers: req.headers,
      body: bodyJson,
    });

    const sendJson = (
      status: number,
      payload: unknown,
      extraHeaders: Record<string, string> = {},
    ) => {
      const json = JSON.stringify(payload);
      res.writeHead(status, {
        "Content-Type": "application/json",
        "x-request-id": "req_mock_123",
        ...extraHeaders,
      });
      res.end(json);
    };

    if (pathname === "/health") {
      sendJson(200, { status: "operational" });
      return;
    }

    if (pathname === "/api/v1/public/models") {
      if (state.catalogMode === "http500") {
        sendJson(500, { error: "upstream error" });
        return;
      }
      if (state.catalogMode === "slow") {
        const timer = setTimeout(() => {
          sendJson(200, buildRawMockCatalogPayload());
        }, 4_000);
        timers.add(timer);
        req.on("close", () => clearTimeout(timer));
        return;
      }
      sendJson(200, buildRawMockCatalogPayload());
      return;
    }

    const authHeader = req.headers.authorization;
    const xApiKey = req.headers["x-api-key"];
    const suppliedKey =
      (typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : undefined) ?? (typeof xApiKey === "string" ? xApiKey.trim() : undefined);

    if (!suppliedKey || suppliedKey !== state.authKey) {
      sendJson(401, { error: { code: "invalid_api_key", message: "Invalid API key" } });
      return;
    }

    if (pathname === "/v1/models") {
      const models = (buildRawMockCatalogPayload().models as Array<{ id: string }>).map((m) => ({
        id: m.id,
        object: "model",
      }));
      sendJson(200, { object: "list", data: models });
      return;
    }

    if (pathname === "/v1/balance") {
      if (state.balanceMode === "200_valid") {
        sendJson(200, { balance: 420.5, currency: "RUB" });
      } else if (state.balanceMode === "200_nan") {
        sendJson(200, { balance: "unavailable", currency: "RUB" });
      } else if (state.balanceMode === "404_fallback") {
        sendJson(404, { error: { code: "not_found", message: "Not found" } });
      } else {
        const timer = setTimeout(() => sendJson(200, { balance: 1 }), 4_000);
        timers.add(timer);
        req.on("close", () => clearTimeout(timer));
      }
      return;
    }

    if (pathname === "/v1/chat/completions") {
      if (state.chatMode === "budget_exceeded") {
        sendJson(429, { error: { code: "budget_exceeded", message: "Budget exceeded" } });
        return;
      }
      if (state.chatMode === "rate_limit_once" && state.chatRateLimitRemaining > 0) {
        state.chatRateLimitRemaining -= 1;
        sendJson(
          429,
          { error: { code: "rate_limit_exceeded", message: "Slow down" } },
          { "Retry-After": "0" },
        );
        return;
      }
      if (state.chatMode === "slow_body") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.write('{"choices":[{"message":{"content":"partial');
        const timer = setTimeout(() => {
          res.end('"}}]}');
        }, 4_000);
        timers.add(timer);
        req.on("close", () => clearTimeout(timer));
        return;
      }
      if (state.chatMode === "oversized_body") {
        const huge = "x".repeat(250_000);
        sendJson(200, { choices: [{ message: { content: huge } }] });
        return;
      }

      const model = String(bodyJson?.model ?? "claude-sonnet-5-5");
      if (model === "failing-model") {
        sendJson(503, { error: { code: "provider_not_configured", message: "Model offline" } });
        return;
      }
      sendJson(200, {
        model,
        choices: [
          {
            message: { role: "assistant", content: `Mock answer from ${model}` },
            finish_reason: "stop",
          },
        ],
        usage: {
          prompt_tokens: 1_000,
          completion_tokens: 200,
          total_tokens: 1_200,
          prompt_tokens_details: { cached_tokens: 500 },
        },
      });
      return;
    }

    if (pathname === "/v1/messages") {
      const model = String(bodyJson?.model ?? "claude-opus-5-5");
      sendJson(200, {
        model,
        stop_reason: "end_turn",
        content: [{ type: "text", text: `Anthropic messages answer from ${model}` }],
        usage: {
          input_tokens: 1_000,
          cache_read_input_tokens: 600,
          output_tokens: 250,
        },
      });
      return;
    }

    if (pathname === "/v1/images/generations") {
      const requestedN = Number(bodyJson?.n ?? 1);
      if (state.imageMode === "b64_png") {
        sendJson(200, {
          data: [{ b64_json: SAMPLE_PNG_BASE64, revised_prompt: "refined png prompt" }],
        });
      } else if (state.imageMode === "b64_webp") {
        sendJson(200, {
          data: [{ b64_json: SAMPLE_WEBP_BASE64 }],
        });
      } else {
        const items = Array.from({ length: requestedN }, (_, idx) => ({
          url: `https://cdn.normahub.test/image-${idx + 1}.png`,
        }));
        sendJson(200, { data: items });
      }
      return;
    }

    sendJson(404, { error: { code: "not_found", message: `Unknown mock path: ${pathname}` } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const origin = `http://127.0.0.1:${port}`;
  const baseUrl = `${origin}/v1`;
  const catalogUrl = `${origin}/api/v1/public/models`;

  return {
    baseUrl,
    catalogUrl,
    origin,
    state,
    makeConfig: (overrides = {}) => ({
      apiKey: state.authKey,
      baseUrl,
      catalogUrl,
      defaultModel: "claude-sonnet-5-5",
      timeoutMs: 10_000,
      maxResponseBytes: 16 * 1024 * 1024,
      offline: false,
      allowInsecureHttp: false,
      warnings: [],
      ...overrides,
    }),
    close: async () => {
      for (const t of timers) clearTimeout(t);
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
