import type { CatalogModel, ModelCategory } from "./types.js";

type Json = Record<string, unknown>;

const VENDOR_CANONICAL: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  deepseek: "DeepSeek",
  alibaba: "Alibaba",
  "z.ai": "Z.ai",
  zai: "Z.ai",
  moonshot: "Moonshot",
};

/**
 * Parses positive prices and converts scientific zeros (e.g. "0E-10"), empty
 * strings, and non-positive sentinel values to null rather than false $0.
 */
export function parsePositivePrice(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed;
}

export function parsePositiveInt(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.trunc(parsed);
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Computes effective cached input discount directly from input and cached prices
 * because upstream `cache_percent` can report "0.00" on discounted models.
 */
export function computeEffectiveCacheDiscount(
  inputPer1M: number | null,
  cachedInputPer1M: number | null,
): number | null {
  if (inputPer1M === null || inputPer1M <= 0 || cachedInputPer1M === null) {
    return null;
  }
  if (cachedInputPer1M >= inputPer1M) {
    return 0;
  }
  return Math.round((1 - cachedInputPer1M / inputPer1M) * 1000) / 10;
}

export function inferVendor(id: string, providerDisplayName?: string, ownedBy?: string): string {
  const candidate = nonEmptyStr(providerDisplayName);
  if (candidate && candidate.toLowerCase() !== "normahub") {
    return VENDOR_CANONICAL[candidate.toLowerCase()] ?? candidate;
  }

  const lower = id.toLowerCase();
  if (lower.startsWith("gemini-")) return "Google";
  if (lower.startsWith("claude-")) return "Anthropic";
  if (/^(gpt-|o1-|o3-|o4-)/.test(lower) || lower.startsWith("gpt-image")) return "OpenAI";
  if (lower.startsWith("grok-")) return "xAI";
  if (lower.startsWith("deepseek-")) return "DeepSeek";
  if (lower.startsWith("qwen")) return "Alibaba";
  if (lower.startsWith("glm-")) return "Z.ai";
  if (lower.startsWith("kimi-")) return "Moonshot";

  const fallbackOwner = nonEmptyStr(ownedBy);
  if (fallbackOwner && fallbackOwner.toLowerCase() !== "normahub") {
    return VENDOR_CANONICAL[fallbackOwner.toLowerCase()] ?? fallbackOwner;
  }
  return "NormaHub";
}

function formatDisplayNameFallback(id: string): string {
  return id
    .split("-")
    .map((segment) => {
      if (segment === "gpt") return "GPT";
      if (segment === "glm") return "GLM";
      return segment.charAt(0).toUpperCase() + segment.slice(1);
    })
    .join(" ");
}

export function isVideoModel(endpoints: readonly string[], id: string): boolean {
  if (endpoints.some((endpoint) => /\/v1\/videos(?:\/|$)/i.test(endpoint))) {
    return true;
  }
  return /video/i.test(id);
}

/**
 * Strips phantom / unsupported video and audio endpoints (for instance, live
 * grok-imagine-image* models carry a stray "/v1/video" endpoint).
 */
export function cleanEndpoints(endpoints: readonly string[]): string[] {
  const cleaned: string[] = [];
  const seen = new Set<string>();
  for (const endpoint of endpoints) {
    const trimmed = endpoint.trim();
    if (!trimmed) continue;
    if (/\/v1\/(videos?|audio)(?:\/|$)/i.test(trimmed)) continue;
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      cleaned.push(trimmed);
    }
  }
  return cleaned;
}

function categoryOf(endpoints: readonly string[], id: string): ModelCategory {
  if (endpoints.some((endpoint) => endpoint.includes("/images/"))) return "image";
  if (/image/i.test(id)) return "image";
  return "llm";
}

function capabilitiesOf(caps: Json | undefined): string[] {
  if (!caps || typeof caps !== "object") return [];
  return Object.entries(caps)
    .filter(([, enabled]) => enabled === true)
    .map(([name]) => name)
    .sort();
}

export function normalizeLiveModel(raw: Json): CatalogModel | null {
  const id = nonEmptyStr(raw.id);
  if (!id) return null;

  const rawEndpoints = Array.isArray(raw.endpoints)
    ? raw.endpoints.filter((entry): entry is string => typeof entry === "string")
    : [];

  if (isVideoModel(rawEndpoints, id)) {
    return null;
  }

  const endpoints = cleanEndpoints(rawEndpoints);
  if (rawEndpoints.length > 0 && endpoints.length === 0) {
    return null;
  }
  const pricing = (raw.pricing && typeof raw.pricing === "object" ? raw.pricing : {}) as Json;
  const page = (
    raw.public_page && typeof raw.public_page === "object" ? raw.public_page : {}
  ) as Json;

  const inputPer1M = parsePositivePrice(pricing.input_price_per_million);
  const outputPer1M = parsePositivePrice(pricing.output_price_per_million);
  const cachedInputPer1M = parsePositivePrice(pricing.input_price_per_million_cached);
  const cachedOutputPer1M = parsePositivePrice(pricing.output_price_per_million_cached);
  const imagePerGeneration = parsePositivePrice(pricing.image_price);

  return {
    id,
    name: nonEmptyStr(page.name) ?? nonEmptyStr(raw.display_name) ?? formatDisplayNameFallback(id),
    vendor: inferVendor(id, nonEmptyStr(raw.provider_display_name), nonEmptyStr(raw.owned_by)),
    category: categoryOf(endpoints, id),
    contextWindow: parsePositiveInt(raw.context_window),
    maxOutputTokens: parsePositiveInt(raw.max_output_tokens),
    capabilities: capabilitiesOf(raw.capabilities as Json | undefined),
    endpoints,
    pricing: {
      currency: nonEmptyStr(pricing.currency) ?? "USD",
      inputPer1M,
      outputPer1M,
      cachedInputPer1M,
      cachedOutputPer1M,
      imagePerGeneration,
      effectiveCacheDiscountPct: computeEffectiveCacheDiscount(inputPer1M, cachedInputPer1M),
    },
    summary: nonEmptyStr(page.summary),
    updatedAt: nonEmptyStr(page.updated_at),
  };
}

export function normalizeLivePayload(raw: unknown): {
  models: CatalogModel[];
  updatedAt?: string;
} {
  if (!raw || typeof raw !== "object") {
    throw new Error("Catalog payload is not a JSON object");
  }
  const obj = raw as Json;
  const rawModels = Array.isArray(obj.models)
    ? obj.models
    : Array.isArray(obj.data)
      ? obj.data
      : null;

  if (!rawModels) {
    throw new Error("Catalog payload missing 'models' array");
  }

  const models: CatalogModel[] = [];
  for (const item of rawModels) {
    if (!item || typeof item !== "object") continue;
    const normalized = normalizeLiveModel(item as Json);
    if (normalized) models.push(normalized);
  }

  if (models.length === 0) {
    throw new Error("Catalog payload normalized to zero non-video models");
  }

  models.sort((a, b) => a.id.localeCompare(b.id));
  return {
    models,
    updatedAt: nonEmptyStr(obj.updated_at),
  };
}

export function formatPrice(value: number | null): string {
  if (value === null) return "n/a";
  if (value === 0) return "0";
  const abs = Math.abs(value);
  const decimals = abs >= 0.001 ? 4 : abs >= 0.000001 ? 6 : 8;
  return value
    .toFixed(decimals)
    .replace(/\.0+$/, "")
    .replace(/(\.\d*?)0+$/, "$1");
}
