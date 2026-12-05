/**
 * Typed error classification and secret-safe formatting for NormaHub MCP.
 */

export function scrubSecrets(text: string): string {
  return text
    .replace(/nr_hub_[A-Za-z0-9_-]+/g, "[REDACTED_API_KEY]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[REDACTED_API_KEY]")
    .replace(/(x-api-key\s*[:=]\s*)\S+/gi, "$1[REDACTED]")
    .replace(/(authorization\s*[:=]\s*(?:Bearer\s+)?)\S+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]");
}

export class NormaHubApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly requestId?: string;
  readonly retryAfterSec?: number;
  readonly retryable: boolean;

  constructor(
    message: string,
    options: {
      status: number;
      code: string;
      requestId?: string;
      retryAfterSec?: number;
      retryable?: boolean;
    },
  ) {
    super(scrubSecrets(message));
    this.name = "NormaHubApiError";
    this.status = options.status;
    this.code = options.code;
    this.requestId = options.requestId;
    this.retryAfterSec = options.retryAfterSec;
    this.retryable = options.retryable ?? false;
  }

  get isMissingEndpoint(): boolean {
    return this.status === 404 || this.status === 405 || this.status === 501;
  }

  get isAuthError(): boolean {
    return this.status === 401 || this.code === "invalid_api_key";
  }
}

function extractFastApiDetail(detail: unknown): string | undefined {
  if (typeof detail === "string" && detail.trim()) {
    return detail.trim();
  }
  if (!Array.isArray(detail)) {
    return undefined;
  }
  const parts = detail
    .map((entry) => {
      if (typeof entry === "string") return entry.trim();
      if (entry && typeof entry === "object") {
        const rec = entry as Record<string, unknown>;
        const msg = typeof rec.msg === "string" ? rec.msg.trim() : "";
        const loc = Array.isArray(rec.loc)
          ? rec.loc.filter((v) => typeof v === "string" || typeof v === "number").join(".")
          : "";
        if (msg) return loc ? `${loc}: ${msg}` : msg;
      }
      return "";
    })
    .filter(Boolean);
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function sanitizeRawErrorText(trimmed: string): string {
  const withoutTags = /<[a-z!/][^>]*>/i.test(trimmed)
    ? trimmed
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    : trimmed;
  return withoutTags.slice(0, 300);
}

function parseJsonErrorPayload(bodyText: string): { code?: string; message?: string } {
  const trimmed = bodyText.trim();
  if (!trimmed) return {};
  try {
    const raw = JSON.parse(trimmed) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { message: sanitizeRawErrorText(trimmed) };
    }
    const parsed = raw as Record<string, unknown>;
    const errObj =
      parsed.error && typeof parsed.error === "object" && !Array.isArray(parsed.error)
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    const rawCode =
      typeof errObj.code === "string" && errObj.code.trim()
        ? errObj.code.trim()
        : typeof errObj.type === "string" && errObj.type.trim()
          ? errObj.type.trim()
          : undefined;
    const message =
      (typeof errObj.message === "string" && errObj.message.trim()) ||
      extractFastApiDetail(parsed.detail) ||
      undefined;
    return { code: rawCode, message };
  } catch {
    return { message: sanitizeRawErrorText(trimmed) };
  }
}

function parseRetryAfterSeconds(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!trimmed) return undefined;
  const num = Number(trimmed);
  if (Number.isFinite(num) && num >= 0) {
    return Math.min(60, Math.ceil(num));
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    const deltaSec = Math.ceil((timestamp - Date.now()) / 1_000);
    return Math.min(60, Math.max(0, deltaSec));
  }
  return undefined;
}

function defaultCodeForStatus(status: number): string {
  switch (status) {
    case 401:
      return "invalid_api_key";
    case 402:
      return "insufficient_balance";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 429:
      return "rate_limit_exceeded";
    case 500:
      return "internal_error";
    case 502:
      return "bad_gateway";
    case 503:
      return "service_unavailable";
    case 504:
      return "gateway_timeout";
    default:
      return `http_${status}`;
  }
}

export function classifyGatewayError(
  status: number,
  bodyText: string,
  statusText: string,
  requestId?: string,
  retryAfterHeader?: string | null,
): NormaHubApiError {
  const { code: rawCode, message: rawMessage } = parseJsonErrorPayload(bodyText);
  const code = rawCode || defaultCodeForStatus(status);
  const baseMessage = rawMessage || statusText || `HTTP ${status}`;
  const retryAfterSec = parseRetryAfterSeconds(retryAfterHeader);

  let hint = "";
  let retryable = false;

  if (status === 401 || code === "invalid_api_key") {
    hint = " Verify NORMAHUB_API_KEY at https://normahub.cc/dashboard.";
  } else if (
    status === 402 ||
    code === "insufficient_balance" ||
    code === "provider_balance_depleted"
  ) {
    hint = " Top up your NormaHub balance at https://normahub.cc/dashboard.";
  } else if (status === 403 || code === "model_not_allowed") {
    hint = " Check whether your API key tier allows access to this model.";
  } else if (status === 429) {
    if (code === "budget_exceeded") {
      retryable = false;
      hint =
        " API key budget limit exceeded; adjust spending limits in https://normahub.cc/dashboard.";
    } else {
      retryable = true;
      hint = retryAfterSec ? ` Retry after ${retryAfterSec}s.` : " Rate limited; retry shortly.";
    }
  } else if (status === 503) {
    if (code === "streaming_not_enabled" || code === "provider_not_configured") {
      retryable = false;
    } else {
      retryable = true;
    }
  } else if (status === 408 || status === 500 || status === 502 || status === 504) {
    retryable = true;
  }

  return new NormaHubApiError(`${baseMessage}.${hint}`.replace(/\.\./g, "."), {
    status,
    code,
    requestId,
    retryAfterSec,
    retryable,
  });
}

export function toToolErrorResult(error: unknown): {
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} {
  if (error instanceof NormaHubApiError) {
    const meta = [
      `code=${error.code}`,
      `status=${error.status}`,
      error.requestId ? `request_id=${error.requestId}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    return {
      isError: true,
      content: [
        {
          type: "text",
          text: scrubSecrets(`Error: ${error.message} [${meta}]`),
        },
      ],
    };
  }

  const raw = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: scrubSecrets(`Error: ${raw}`),
      },
    ],
  };
}
