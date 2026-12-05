import { type CatalogModel, supportsMessagesOnly } from "../catalog/index.js";
import type { NormaHubConfig } from "../config.js";
import { classifyGatewayError, NormaHubApiError } from "../errors.js";
import { combineAbortSignals, isAbortLikeError, readResponseTextWithLimit } from "../http-utils.js";
import { USER_AGENT } from "../version.js";

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

export interface TextCompletionResult {
  model: string;
  endpoint: "/v1/chat/completions" | "/v1/messages";
  text: string;
  finishReason: string | null;
  latencyMs: number;
  requestId?: string;
  usage: TokenUsage;
}

export interface GeneratedImageItem {
  url?: string;
  b64Json?: string;
  mimeType: string;
  revisedPrompt?: string;
}

export interface ImageGenerationResult {
  model: string;
  items: GeneratedImageItem[];
  latencyMs: number;
  requestId?: string;
}

export interface AccountStatusResult {
  authenticated: boolean;
  verificationSource: "balance_endpoint" | "models_endpoint";
  balance?: number;
  currency?: string;
  activeModelsCount?: number;
  requestId?: string;
  note: string;
}

export interface GatewayHealthResult {
  status: "operational" | "degraded" | "unreachable";
  pingMs: number;
  baseUrl: string;
  apiKeyConfigured: boolean;
  timestamp: string;
  upstreamStatus?: number;
  endpoints: {
    chat: string;
    responses: string;
    messages: string;
    images: string;
    models: string;
    catalog: string;
  };
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Strips an optional `data:image/<mime>;base64,` data-URI prefix before decoding/embedding.
 */
export function stripImageDataUriPrefix(raw: string): string {
  const trimmed = raw.trim();
  const match = /^data:image\/[A-Za-z0-9.+-]+;base64,([\s\S]+)$/i.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

/**
 * Inspects decoded magic bytes and returns a validated image MIME type, or null
 * when bytes do not match PNG, JPEG, WebP, or GIF signatures.
 */
export function sniffImageMimeType(base64Data: string): string | null {
  const clean = stripImageDataUriPrefix(base64Data);
  const sample = Buffer.from(clean.slice(0, 32), "base64");
  if (
    sample.length >= 4 &&
    sample[0] === 0x89 &&
    sample[1] === 0x50 &&
    sample[2] === 0x4e &&
    sample[3] === 0x47
  ) {
    return "image/png";
  }
  if (sample.length >= 3 && sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    sample.length >= 12 &&
    sample[0] === 0x52 &&
    sample[1] === 0x49 &&
    sample[2] === 0x46 &&
    sample[3] === 0x46 &&
    sample[8] === 0x57 &&
    sample[9] === 0x45 &&
    sample[10] === 0x42 &&
    sample[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    sample.length >= 4 &&
    sample[0] === 0x47 &&
    sample[1] === 0x49 &&
    sample[2] === 0x46 &&
    sample[3] === 0x38
  ) {
    return "image/gif";
  }
  return null;
}

export function detectImageMimeType(base64Data: string): string {
  return sniffImageMimeType(base64Data) ?? "image/png";
}

function isHttpOrHttpsUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function extractOpenAiMessageText(message: Record<string, unknown>): string {
  if (typeof message.content === "string") {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    const parts: string[] = [];
    for (const block of message.content) {
      if (typeof block === "string") {
        parts.push(block);
        continue;
      }
      if (block && typeof block === "object") {
        const rec = block as Record<string, unknown>;
        if (typeof rec.text === "string") {
          parts.push(rec.text);
        } else if (typeof rec.content === "string") {
          parts.push(rec.content);
        }
      }
    }
    if (parts.length > 0) {
      return parts.join("");
    }
  }
  if (typeof message.refusal === "string" && message.refusal.trim()) {
    return `[Refusal] ${message.refusal.trim()}`;
  }
  return "";
}

function finiteNumberOrUndefined(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function nonNegInt(value: unknown): number {
  const num = finiteNumberOrUndefined(value);
  return num !== undefined && num >= 0 ? Math.trunc(num) : 0;
}

export class NormaHubClient {
  private readonly config: NormaHubConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: NormaHubConfig, fetchImpl: typeof fetch = fetch) {
    this.config = config;
    this.fetchImpl = fetchImpl;
  }

  withApiKey(apiKey: string): NormaHubClient {
    return new NormaHubClient({ ...this.config, apiKey: apiKey.trim() }, this.fetchImpl);
  }

  private requireApiKey(): string {
    if (!this.config.apiKey) {
      throw new NormaHubApiError(
        "NORMAHUB_API_KEY is missing. Configure an API key from https://normahub.cc/dashboard.",
        {
          status: 401,
          code: "missing_api_key",
          retryable: false,
        },
      );
    }
    return this.config.apiKey;
  }

  private async requestJson<T>(
    relativePath: string,
    options: {
      method?: "GET" | "POST";
      body?: unknown;
      headers?: Record<string, string>;
      timeoutMs?: number;
      maxAttempts?: number;
      retryOnTimeout?: boolean;
      signal?: AbortSignal;
      requireAuth?: boolean;
    } = {},
  ): Promise<{ data: T; requestId?: string }> {
    const requireAuth = options.requireAuth ?? true;
    const apiKey = requireAuth ? this.requireApiKey() : this.config.apiKey;
    const method = options.method ?? "GET";
    const timeoutMs = options.timeoutMs ?? this.config.timeoutMs;
    const maxAttempts = options.maxAttempts ?? 3;
    const retryOnTimeout = options.retryOnTimeout ?? method === "GET";
    const cleanPath = relativePath.replace(/^\/+/, "");
    const url = `${this.config.baseUrl}/${cleanPath}`;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      if (options.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Request aborted");
      }

      const { signal, timeoutSignal } = combineAbortSignals(timeoutMs, options.signal);
      const headers: Record<string, string> = {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        ...options.headers,
      };
      if (apiKey) {
        headers.Authorization = `Bearer ${apiKey}`;
      }
      if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }

      let response: Response;
      try {
        response = await this.fetchImpl(url, {
          method,
          headers,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
          signal,
        });
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        if (timeoutSignal.aborted || isAbortLikeError(error)) {
          const timeoutErr = new NormaHubApiError(
            `Gateway request timed out after ${timeoutMs}ms (${cleanPath}).`,
            { status: 504, code: "request_timeout", retryable: retryOnTimeout },
          );
          if (retryOnTimeout && attempt < maxAttempts) {
            await sleepWithAbort(attempt * 300, options.signal);
            continue;
          }
          throw timeoutErr;
        }
        const netErr = new NormaHubApiError(
          `Network error reaching NormaHub gateway: ${error instanceof Error ? error.message : String(error)}`,
          { status: 502, code: "network_error", retryable: method === "GET" },
        );
        if (method === "GET" && attempt < maxAttempts) {
          await sleepWithAbort(attempt * 300, options.signal);
          continue;
        }
        throw netErr;
      }

      const requestId = response.headers.get("x-request-id") ?? undefined;
      let text: string;
      try {
        text = await readResponseTextWithLimit(response, this.config.maxResponseBytes, {
          signal,
        });
      } catch (error) {
        if (options.signal?.aborted) {
          throw error;
        }
        if (error instanceof NormaHubApiError) {
          throw error;
        }
        if (timeoutSignal.aborted || isAbortLikeError(error)) {
          const timeoutErr = new NormaHubApiError(
            `Gateway response body timed out after ${timeoutMs}ms (${cleanPath}).`,
            { status: 504, code: "response_timeout", requestId, retryable: retryOnTimeout },
          );
          if (retryOnTimeout && attempt < maxAttempts) {
            await sleepWithAbort(attempt * 300, options.signal);
            continue;
          }
          throw timeoutErr;
        }
        throw error;
      }

      if (!response.ok) {
        const apiError = classifyGatewayError(
          response.status,
          text,
          response.statusText,
          requestId,
          response.headers.get("retry-after"),
        );
        if (apiError.retryable && attempt < maxAttempts) {
          const delayMs = apiError.retryAfterSec
            ? Math.min(5_000, apiError.retryAfterSec * 1_000)
            : attempt * 400;
          await sleepWithAbort(delayMs, options.signal);
          continue;
        }
        throw apiError;
      }

      if (!text.trim()) {
        throw new NormaHubApiError(
          `Gateway returned empty response body on /${cleanPath} (status ${response.status}).`,
          { status: 502, code: "invalid_response", requestId, retryable: false },
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text) as unknown;
      } catch {
        throw new NormaHubApiError(
          `Gateway returned invalid JSON on /${cleanPath} (status ${response.status}).`,
          { status: 502, code: "invalid_json", requestId, retryable: false },
        );
      }

      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new NormaHubApiError(
          `Gateway returned non-object JSON payload on /${cleanPath} (status ${response.status}).`,
          { status: 502, code: "invalid_response", requestId, retryable: false },
        );
      }

      return { data: parsed as T, requestId };
    }

    throw new NormaHubApiError(`Exhausted retry attempts on /${cleanPath}.`, {
      status: 502,
      code: "retries_exhausted",
      retryable: false,
    });
  }

  async createTextCompletion(params: {
    model: string;
    modelMeta?: CatalogModel;
    prompt: string;
    system?: string;
    temperature?: number;
    maxTokens?: number;
    jsonMode?: boolean;
    signal?: AbortSignal;
  }): Promise<TextCompletionResult> {
    const startedAt = Date.now();
    const useAnthropicMessages = params.modelMeta ? supportsMessagesOnly(params.modelMeta) : false;

    if (useAnthropicMessages) {
      const apiKey = this.requireApiKey();
      const systemParts: string[] = [];
      if (params.system) systemParts.push(params.system);
      if (params.jsonMode) {
        systemParts.push(
          "Respond strictly with a single valid JSON object and no markdown wrapper.",
        );
      }

      const body: Record<string, unknown> = {
        model: params.model,
        max_tokens: params.maxTokens ?? 4096,
        stream: false,
        messages: [{ role: "user", content: params.prompt }],
      };
      if (systemParts.length > 0) {
        body.system = systemParts.join("\n\n");
      }
      if (params.temperature !== undefined) {
        body.temperature = params.temperature;
      }

      const { data, requestId } = await this.requestJson<Record<string, unknown>>("messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body,
        retryOnTimeout: false,
        signal: params.signal,
      });

      const contentBlocks = Array.isArray(data.content) ? data.content : [];
      const text = contentBlocks
        .filter((block): block is { type?: string; text?: string } =>
          Boolean(block && typeof block === "object"),
        )
        .filter((block) => block.type === "text" && typeof block.text === "string")
        .map((block) => block.text ?? "")
        .join("");

      const usageObj =
        data.usage && typeof data.usage === "object" ? (data.usage as Record<string, unknown>) : {};
      const inputTokens = nonNegInt(usageObj.input_tokens);
      const cachedInputTokens = nonNegInt(usageObj.cache_read_input_tokens);
      const outputTokens = nonNegInt(usageObj.output_tokens);

      return {
        model: typeof data.model === "string" && data.model ? data.model : params.model,
        endpoint: "/v1/messages",
        text,
        finishReason: typeof data.stop_reason === "string" ? data.stop_reason : null,
        latencyMs: Date.now() - startedAt,
        requestId,
        usage: {
          inputTokens,
          cachedInputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
        },
      };
    }

    const messages: Array<{ role: "system" | "user"; content: string }> = [];
    if (params.system) {
      messages.push({ role: "system", content: params.system });
    }
    messages.push({ role: "user", content: params.prompt });

    const body: Record<string, unknown> = {
      model: params.model,
      messages,
      stream: false,
    };
    if (params.temperature !== undefined) {
      body.temperature = params.temperature;
    }
    if (params.maxTokens !== undefined) {
      body.max_tokens = params.maxTokens;
    }
    if (params.jsonMode) {
      body.response_format = { type: "json_object" };
    }

    const { data, requestId } = await this.requestJson<Record<string, unknown>>(
      "chat/completions",
      {
        method: "POST",
        body,
        retryOnTimeout: false,
        signal: params.signal,
      },
    );

    const choices = Array.isArray(data.choices) ? data.choices : [];
    const first =
      choices[0] && typeof choices[0] === "object" ? (choices[0] as Record<string, unknown>) : {};
    const message =
      first.message && typeof first.message === "object"
        ? (first.message as Record<string, unknown>)
        : {};
    const content = extractOpenAiMessageText(message);

    const usageObj =
      data.usage && typeof data.usage === "object" ? (data.usage as Record<string, unknown>) : {};
    const promptDetails =
      usageObj.prompt_tokens_details && typeof usageObj.prompt_tokens_details === "object"
        ? (usageObj.prompt_tokens_details as Record<string, unknown>)
        : {};

    const inputTokens = nonNegInt(usageObj.prompt_tokens);
    const cachedInputTokens = nonNegInt(promptDetails.cached_tokens);
    const outputTokens = nonNegInt(usageObj.completion_tokens);

    return {
      model: typeof data.model === "string" && data.model ? data.model : params.model,
      endpoint: "/v1/chat/completions",
      text: content,
      finishReason: typeof first.finish_reason === "string" ? first.finish_reason : null,
      latencyMs: Date.now() - startedAt,
      requestId,
      usage: {
        inputTokens,
        cachedInputTokens,
        outputTokens,
        totalTokens: nonNegInt(usageObj.total_tokens) || inputTokens + outputTokens,
      },
    };
  }

  async generateImage(params: {
    model: string;
    prompt: string;
    size?: string;
    n?: number;
    quality?: "standard" | "hd" | "auto";
    responseFormat?: "url" | "b64_json";
    signal?: AbortSignal;
  }): Promise<ImageGenerationResult> {
    const startedAt = Date.now();
    const body: Record<string, unknown> = {
      model: params.model,
      prompt: params.prompt,
      n: params.n ?? 1,
      size: params.size ?? "1024x1024",
    };
    if (params.quality && params.quality !== "auto") {
      body.quality = params.quality;
    }
    if (params.responseFormat) {
      body.response_format = params.responseFormat;
    }

    const { data, requestId } = await this.requestJson<Record<string, unknown>>(
      "images/generations",
      {
        method: "POST",
        body,
        timeoutMs: Math.max(this.config.timeoutMs, 180_000),
        maxAttempts: 2,
        retryOnTimeout: false,
        signal: params.signal,
      },
    );

    const rawItems = Array.isArray(data.data) ? data.data : [];
    const items: GeneratedImageItem[] = [];
    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const item = rawItem as Record<string, unknown>;
      const rawUrl = typeof item.url === "string" && item.url.trim() ? item.url.trim() : undefined;
      const url = rawUrl && isHttpOrHttpsUrl(rawUrl) ? rawUrl : undefined;
      const rawB64 =
        typeof item.b64_json === "string" && item.b64_json.trim()
          ? stripImageDataUriPrefix(item.b64_json)
          : undefined;
      const revisedPrompt =
        typeof item.revised_prompt === "string" && item.revised_prompt
          ? item.revised_prompt
          : undefined;

      if (rawB64) {
        if (rawB64.length > this.config.maxResponseBytes) {
          throw new NormaHubApiError(
            `Gateway returned oversized base64 image payload (${rawB64.length} chars).`,
            { status: 502, code: "image_too_large", requestId, retryable: false },
          );
        }
        const detectedMime = sniffImageMimeType(rawB64);
        if (!detectedMime) {
          throw new NormaHubApiError(
            "Gateway returned invalid non-image base64 payload in b64_json.",
            { status: 502, code: "invalid_image_data", requestId, retryable: false },
          );
        }
        items.push({
          url,
          b64Json: rawB64,
          mimeType: detectedMime,
          revisedPrompt,
        });
        continue;
      }

      if (url) {
        items.push({
          url,
          mimeType: "image/png",
          revisedPrompt,
        });
      }
    }

    if (items.length === 0) {
      throw new NormaHubApiError("Gateway returned no valid generated images (empty data array).", {
        status: 502,
        code: "empty_image_response",
        requestId,
        retryable: false,
      });
    }

    return {
      model: params.model,
      items,
      latencyMs: Date.now() - startedAt,
      requestId,
    };
  }

  async getAccountStatus(signal?: AbortSignal): Promise<AccountStatusResult> {
    this.requireApiKey();

    try {
      const { data, requestId } = await this.requestJson<Record<string, unknown>>("balance", {
        method: "GET",
        timeoutMs: Math.min(5_000, this.config.timeoutMs),
        maxAttempts: 1,
        signal,
      });

      const balance =
        finiteNumberOrUndefined(data.balance) ??
        finiteNumberOrUndefined(data.balance_rub) ??
        finiteNumberOrUndefined(data.credits) ??
        finiteNumberOrUndefined(data.available);

      const currency =
        typeof data.currency === "string" && data.currency.trim()
          ? data.currency.trim()
          : undefined;

      return {
        authenticated: true,
        verificationSource: "balance_endpoint",
        balance,
        currency,
        requestId,
        note:
          balance !== undefined
            ? "Account balance retrieved from /v1/balance."
            : "API key verified via /v1/balance (numeric balance field not present in response).",
      };
    } catch (error) {
      if (signal?.aborted) {
        throw error;
      }
      if (
        !(error instanceof NormaHubApiError) ||
        error.isAuthError ||
        error.status === 403 ||
        (!error.isMissingEndpoint &&
          error.code !== "request_timeout" &&
          error.code !== "response_timeout" &&
          error.code !== "invalid_json" &&
          error.code !== "invalid_response")
      ) {
        throw error;
      }
    }

    const { data, requestId } = await this.requestJson<Record<string, unknown>>("models", {
      method: "GET",
      timeoutMs: Math.min(8_000, this.config.timeoutMs),
      maxAttempts: 1,
      signal,
    });

    const activeModelsCount = Array.isArray(data.data) ? data.data.length : undefined;

    return {
      authenticated: true,
      verificationSource: "models_endpoint",
      activeModelsCount,
      requestId,
      note: "API key verified via authenticated /v1/models (/v1/balance is not exposed by this gateway; check live balance at https://normahub.cc/dashboard).",
    };
  }

  async getGatewayStatus(signal?: AbortSignal): Promise<GatewayHealthResult> {
    const startedAt = Date.now();
    const origin = new URL(this.config.baseUrl).origin;
    const healthUrl = `${origin}/health`;

    let status: GatewayHealthResult["status"] = "unreachable";
    let upstreamStatus: number | undefined;

    try {
      const { signal: combinedSignal } = combineAbortSignals(8_000, signal);
      const response = await this.fetchImpl(healthUrl, {
        headers: {
          Accept: "application/json",
          "User-Agent": USER_AGENT,
        },
        signal: combinedSignal,
      });
      upstreamStatus = response.status;
      status = response.ok ? "operational" : "degraded";
      await response.body?.cancel().catch(() => {});
    } catch {
      status = "unreachable";
    }

    return {
      status,
      pingMs: Date.now() - startedAt,
      baseUrl: this.config.baseUrl,
      apiKeyConfigured: Boolean(this.config.apiKey),
      timestamp: new Date().toISOString(),
      upstreamStatus,
      endpoints: {
        chat: `${this.config.baseUrl}/chat/completions`,
        responses: `${this.config.baseUrl}/responses`,
        messages: `${this.config.baseUrl}/messages`,
        images: `${this.config.baseUrl}/images/generations`,
        models: `${this.config.baseUrl}/models`,
        catalog: this.config.catalogUrl,
      },
    };
  }
}
