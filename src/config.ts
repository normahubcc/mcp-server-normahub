/**
 * Runtime configuration loader for NormaHub MCP Server.
 *
 * Pure function with zero module-level mutable singletons so tests and HTTP
 * sessions can instantiate isolated configurations cleanly.
 */

export const DEFAULT_BASE_URL = "https://api.normahub.cc/v1";
export const DEFAULT_CATALOG_URL = "https://api.normahub.cc/api/v1/public/models";
export const DEFAULT_MODEL = "claude-sonnet-5-5";
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

export interface NormaHubConfig {
  apiKey: string;
  baseUrl: string;
  catalogUrl: string;
  defaultModel: string;
  defaultImageModel?: string;
  timeoutMs: number;
  maxResponseBytes: number;
  offline: boolean;
  allowInsecureHttp: boolean;
  warnings: string[];
}

function parseBoundedInt(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!raw || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function parseBool(raw: string | undefined): boolean {
  const normalized = raw?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized === "127.0.0.1" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1"
  );
}

/**
 * Enforces HTTPS for remote NormaHub/proxy endpoints while permitting HTTP for
 * local loopback addresses (e.g., local test mocks or local SSH tunnels) or
 * explicit opt-in via NORMAHUB_ALLOW_INSECURE_HTTP=1.
 */
export function validateEndpointUrl(raw: string, allowInsecureHttp: boolean): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid endpoint URL syntax.");
  }

  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(
      `Refusing endpoint URL with embedded credentials (${parsed.protocol}//${parsed.host}).`,
    );
  }

  if (parsed.protocol === "https:") {
    // Allowed unconditionally.
  } else if (parsed.protocol === "http:") {
    if (!isLoopbackHostname(parsed.hostname) && !allowInsecureHttp) {
      throw new Error(
        `Refusing insecure HTTP endpoint for non-loopback host (${parsed.protocol}//${parsed.host}). Set NORMAHUB_ALLOW_INSECURE_HTTP=1 to override.`,
      );
    }
  } else {
    throw new Error(
      `Unsupported endpoint protocol (${parsed.protocol}) for host ${parsed.host}. Expected https:.`,
    );
  }

  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname}${parsed.search}`;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): NormaHubConfig {
  const warnings: string[] = [];
  const allowInsecureHttp = parseBool(env.NORMAHUB_ALLOW_INSECURE_HTTP);
  const offline = parseBool(env.NORMAHUB_OFFLINE);

  let baseUrl = DEFAULT_BASE_URL;
  const rawBaseUrl = env.NORMAHUB_BASE_URL?.trim();
  if (rawBaseUrl) {
    try {
      baseUrl = validateEndpointUrl(rawBaseUrl, allowInsecureHttp);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Invalid URL";
      warnings.push(
        `[NormaHub MCP] Invalid NORMAHUB_BASE_URL (${reason}). Falling back to ${DEFAULT_BASE_URL}.`,
      );
    }
  }

  let catalogUrl = DEFAULT_CATALOG_URL;
  const rawCatalogUrl = env.NORMAHUB_CATALOG_URL?.trim();
  if (rawCatalogUrl) {
    try {
      catalogUrl = validateEndpointUrl(rawCatalogUrl, allowInsecureHttp);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Invalid URL";
      warnings.push(
        `[NormaHub MCP] Invalid NORMAHUB_CATALOG_URL (${reason}). Falling back to ${DEFAULT_CATALOG_URL}.`,
      );
    }
  }

  const defaultImageModel = env.NORMAHUB_DEFAULT_IMAGE_MODEL?.trim() || undefined;

  return {
    apiKey: env.NORMAHUB_API_KEY?.trim() ?? "",
    baseUrl,
    catalogUrl,
    defaultModel: env.NORMAHUB_DEFAULT_MODEL?.trim() || DEFAULT_MODEL,
    defaultImageModel,
    timeoutMs: parseBoundedInt(env.NORMAHUB_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 1_000, 600_000),
    maxResponseBytes: parseBoundedInt(
      env.NORMAHUB_MAX_RESPONSE_BYTES,
      DEFAULT_MAX_RESPONSE_BYTES,
      65_536,
      64 * 1024 * 1024,
    ),
    offline,
    allowInsecureHttp,
    warnings,
  };
}

export function formatStartupDiagnostics(
  config: NormaHubConfig,
  options: { skipMissingKeyWarning?: boolean } = {},
): string[] {
  const lines = [...config.warnings];
  if (!config.apiKey && !options.skipMissingKeyWarning) {
    lines.push(
      "[NormaHub MCP] NORMAHUB_API_KEY is not set. Catalog tools and normahub://status work without a key; paid chat, image, and balance calls require an API key from https://normahub.cc/dashboard.",
    );
  }
  return lines;
}
