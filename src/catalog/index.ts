import { combineAbortSignals, readResponseTextWithLimit } from "../http-utils.js";
import { USER_AGENT } from "../version.js";
import { formatPrice, normalizeLivePayload } from "./normalize.js";
import { BUNDLED_MODELS, BUNDLED_SNAPSHOT_DATE } from "./snapshot.js";
import type { Catalog, CatalogModel, ModelCategory } from "./types.js";

export type { Catalog, CatalogModel, CatalogSource, ModelCategory, ModelPricing } from "./types.js";
export { BUNDLED_MODELS, BUNDLED_SNAPSHOT_DATE, formatPrice, normalizeLivePayload };

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const DEFAULT_FAILURE_COOLDOWN_MS = 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const FLAGSHIP_IMAGE_ORDER = [
  "gpt-image-2.5-sunburst",
  "gpt-image-2.5-flare",
  "grok-imagine-image-2.0",
  "gpt-image-2",
  "grok-imagine-image",
];

export interface CatalogServiceOptions {
  catalogUrl: string;
  offline?: boolean;
  ttlMs?: number;
  failureCooldownMs?: number;
  fetchTimeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  bundledModels?: readonly CatalogModel[];
  bundledSnapshotDate?: string;
  now?: () => number;
}

export class CatalogService {
  private readonly catalogUrl: string;
  private readonly offline: boolean;
  private readonly ttlMs: number;
  private readonly failureCooldownMs: number;
  private readonly fetchTimeoutMs: number;
  private readonly maxBytes: number;
  private readonly fetchImpl: typeof fetch;
  private readonly bundledModels: readonly CatalogModel[];
  private readonly bundledSnapshotDate: string;
  private readonly now: () => number;

  private cachedLiveCatalog: Catalog | null = null;
  private cacheExpiresAt = 0;
  private failureCooldownUntil = 0;
  private lastFailureWarning: string | undefined;
  private inFlight: Promise<Catalog> | null = null;

  constructor(options: CatalogServiceOptions) {
    this.catalogUrl = options.catalogUrl;
    this.offline = options.offline ?? false;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.failureCooldownMs = options.failureCooldownMs ?? DEFAULT_FAILURE_COOLDOWN_MS;
    this.fetchTimeoutMs = options.fetchTimeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_CATALOG_BYTES;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.bundledModels = options.bundledModels ?? BUNDLED_MODELS;
    this.bundledSnapshotDate = options.bundledSnapshotDate ?? BUNDLED_SNAPSHOT_DATE;
    this.now = options.now ?? (() => Date.now());
  }

  private buildBundledFallback(warning?: string): Catalog {
    return {
      models: [...this.bundledModels],
      source: "bundled",
      fetchedAt: this.bundledSnapshotDate,
      updatedAt: this.bundledSnapshotDate,
      warning,
    };
  }

  private async fetchLiveCatalogOnce(signal?: AbortSignal): Promise<Catalog> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (signal?.aborted) {
        throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
      }
      try {
        const combined = combineAbortSignals(this.fetchTimeoutMs, signal);
        const response = await this.fetchImpl(this.catalogUrl, {
          headers: {
            Accept: "application/json",
            "User-Agent": USER_AGENT,
          },
          signal: combined.signal,
        });

        const text = await readResponseTextWithLimit(response, this.maxBytes, {
          signal: combined.signal,
        });

        if (!response.ok) {
          throw new Error(`Catalog HTTP ${response.status} ${response.statusText}`.trim());
        }

        const payload = JSON.parse(text) as unknown;
        const { models, updatedAt } = normalizeLivePayload(payload);

        return {
          models,
          source: "live",
          fetchedAt: new Date(this.now()).toISOString(),
          updatedAt,
        };
      } catch (error) {
        lastError = error;
        if (signal?.aborted) throw error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  async getCatalog(
    options: { forceRefresh?: boolean; signal?: AbortSignal } = {},
  ): Promise<Catalog> {
    if (this.offline) {
      return this.buildBundledFallback(
        "NORMAHUB_OFFLINE is enabled; using bundled model snapshot.",
      );
    }

    const currentTime = this.now();
    if (!options.forceRefresh) {
      if (this.cachedLiveCatalog && currentTime < this.cacheExpiresAt) {
        return this.cachedLiveCatalog;
      }
      if (currentTime < this.failureCooldownUntil) {
        if (this.cachedLiveCatalog) {
          return {
            ...this.cachedLiveCatalog,
            warning: this.lastFailureWarning,
          };
        }
        return this.buildBundledFallback(this.lastFailureWarning);
      }
    }

    if (!this.inFlight) {
      // Decouple shared fetch lifecycle from any single caller's AbortSignal so one aborted
      // request never cancels or failure-poisons concurrent waiters.
      this.inFlight = this.fetchLiveCatalogOnce()
        .then((live) => {
          this.cachedLiveCatalog = live;
          this.cacheExpiresAt = this.now() + this.ttlMs;
          this.failureCooldownUntil = 0;
          this.lastFailureWarning = undefined;
          return live;
        })
        .catch((error: unknown) => {
          const reason = error instanceof Error ? error.message : String(error);
          const warning = `Live catalog refresh failed (${reason}); using fallback snapshot.`;
          this.lastFailureWarning = warning;
          this.failureCooldownUntil = this.now() + this.failureCooldownMs;
          if (this.cachedLiveCatalog) {
            return {
              ...this.cachedLiveCatalog,
              warning,
            };
          }
          return this.buildBundledFallback(warning);
        })
        .finally(() => {
          this.inFlight = null;
        });
    }

    const signal = options.signal;
    if (!signal) {
      return this.inFlight;
    }
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error("Aborted");
    }
    return new Promise<Catalog>((resolve, reject) => {
      const onAbort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.inFlight?.then(
        (catalog) => {
          signal.removeEventListener("abort", onAbort);
          resolve(catalog);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }
}

export function supportsMessagesOnly(model: CatalogModel): boolean {
  return (
    model.endpoints.includes("/v1/messages") && !model.endpoints.includes("/v1/chat/completions")
  );
}

export function findSimilarModelIds(
  models: readonly CatalogModel[],
  query: string,
  expectedCategory?: ModelCategory,
): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const pool = expectedCategory
    ? models.filter((model) => model.category === expectedCategory)
    : models;

  const tokens = normalized.split(/[-_.:\s]+/).filter((t) => t.length >= 2);
  const scored = pool.map((model) => {
    const idLower = model.id.toLowerCase();
    const nameLower = model.name.toLowerCase();
    let score = 0;
    if (idLower.startsWith(normalized)) score += 100;
    if (idLower.includes(normalized) || nameLower.includes(normalized)) score += 60;
    for (const token of tokens) {
      if (idLower.includes(token)) score += 20;
      if (nameLower.includes(token)) score += 10;
    }
    return { id: model.id, score };
  });

  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  return scored
    .filter((item) => item.score > 0)
    .slice(0, 5)
    .map((item) => item.id);
}

export function resolveModel(
  catalog: Catalog,
  id: string,
  expectedCategory?: ModelCategory,
): CatalogModel {
  const trimmed = id.trim();
  const match = catalog.models.find((model) => model.id === trimmed);
  if (!match) {
    const suggestions = findSimilarModelIds(catalog.models, trimmed, expectedCategory);
    const hint = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(", ")}?` : "";
    throw new Error(`Unknown model "${trimmed}".${hint} Run normahub_list_models to inspect IDs.`);
  }

  if (expectedCategory && match.category !== expectedCategory) {
    throw new Error(
      `Model "${match.id}" has category "${match.category}", expected "${expectedCategory}".`,
    );
  }

  return match;
}

export function pickDefaultImageModel(
  models: readonly CatalogModel[],
  preferredId?: string,
): CatalogModel {
  const imageModels = models.filter((model) => model.category === "image");
  if (imageModels.length === 0) {
    throw new Error("No image generation models are available in the NormaHub catalog.");
  }

  if (preferredId) {
    const preferred = imageModels.find((model) => model.id === preferredId.trim());
    if (preferred) return preferred;
  }

  for (const candidate of FLAGSHIP_IMAGE_ORDER) {
    const match = imageModels.find((model) => model.id === candidate);
    if (match) return match;
  }

  const last = imageModels[imageModels.length - 1];
  if (!last) {
    throw new Error("No image generation models are available in the NormaHub catalog.");
  }
  return last;
}
