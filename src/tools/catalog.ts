import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  type CatalogModel,
  type CatalogService,
  formatPrice,
  resolveModel,
  supportsMessagesOnly,
} from "../catalog/index.js";
import { toToolErrorResult } from "../errors.js";

export interface CostCalculation {
  perRequestUsd: number | null;
  totalUsd: number | null;
  note: string;
}

export function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function computeCostEstimate(
  model: CatalogModel,
  params: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    images: number;
    requests: number;
  },
): CostCalculation {
  if (model.category === "image") {
    const unit = model.pricing.imagePerGeneration;
    if (unit === null) {
      return {
        perRequestUsd: null,
        totalUsd: null,
        note: "Image pricing is not published in the catalog for this model.",
      };
    }
    const rawPerRequestUsd = unit * params.images;
    const perRequestUsd = roundUsd(rawPerRequestUsd);
    const totalUsd = roundUsd(rawPerRequestUsd * params.requests);
    return {
      perRequestUsd,
      totalUsd,
      note: `${params.images} image(s) x $${formatPrice(unit)}/image x ${params.requests} request(s).`,
    };
  }

  const inputPrice = model.pricing.inputPer1M;
  const outputPrice = model.pricing.outputPer1M;
  if (inputPrice === null || outputPrice === null) {
    return {
      perRequestUsd: null,
      totalUsd: null,
      note: "Token pricing is incomplete in the catalog for this model.",
    };
  }

  const uncachedInput = Math.max(0, params.inputTokens - params.cachedInputTokens);
  const cachedInputRate = model.pricing.cachedInputPer1M ?? inputPrice;
  const inputUsd = (uncachedInput * inputPrice) / 1_000_000;
  const cachedUsd = (params.cachedInputTokens * cachedInputRate) / 1_000_000;
  const outputUsd = (params.outputTokens * outputPrice) / 1_000_000;
  const rawPerRequestUsd = inputUsd + cachedUsd + outputUsd;
  const perRequestUsd = roundUsd(rawPerRequestUsd);
  const totalUsd = roundUsd(rawPerRequestUsd * params.requests);

  const cacheNote =
    params.cachedInputTokens > 0
      ? ` (${params.cachedInputTokens} cached @ $${formatPrice(cachedInputRate)}/1M)`
      : "";
  return {
    perRequestUsd,
    totalUsd,
    note: `${params.inputTokens} in${cacheNote} + ${params.outputTokens} out x ${params.requests} request(s).`,
  };
}

type TaskType = "coding" | "reasoning" | "fast_cheap" | "long_context" | "general" | "image";
type BudgetTier = "low" | "balanced" | "premium";

function blendedPricePer1M(model: CatalogModel): number | null {
  if (model.category === "image") {
    return model.pricing.imagePerGeneration;
  }
  const inP = model.pricing.inputPer1M;
  const outP = model.pricing.outputPer1M;
  if (inP === null && outP === null) return null;
  if (inP !== null && outP !== null) return (inP + outP * 3) / 4;
  return inP ?? outP;
}

function scoreModelForRecommendation(
  model: CatalogModel,
  params: {
    task: TaskType;
    budget: BudgetTier;
    preferredVendor?: string;
  },
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];
  const lowerId = model.id.toLowerCase();
  const price = blendedPricePer1M(model);

  if (params.preferredVendor) {
    if (model.vendor.toLowerCase() === params.preferredVendor.toLowerCase()) {
      score += 45;
      reasons.push(`matches preferred vendor ${model.vendor}`);
    }
  }

  if (model.category === "image") {
    if (lowerId.includes("2.5-sunburst") || lowerId.includes("2.0")) {
      score += 35;
      reasons.push("flagship image generation tier");
    } else if (lowerId.includes("2.5-flare")) {
      score += 28;
    } else {
      score += 18;
    }
    if (price !== null) {
      if (params.budget === "low") score += Math.max(0, 30 - price * 300);
      else if (params.budget === "balanced") score += Math.max(0, 15 - price * 120);
    }
    return { score, reasons };
  }

  const caps = new Set(model.capabilities);
  if (caps.has("tools")) score += 6;
  if (caps.has("reasoning")) {
    score += params.task === "reasoning" || params.task === "coding" ? 22 : 8;
    if (params.task === "reasoning" || params.task === "coding") {
      reasons.push("supports reasoning");
    }
  }

  const ctx = model.contextWindow ?? 0;
  if (params.task === "long_context") {
    score += Math.min(50, Math.round(ctx / 20_000));
    if (ctx >= 400_000) reasons.push(`${ctx.toLocaleString("en-US")} context window`);
  } else if (ctx >= 200_000) {
    score += 10;
  }

  if (params.task === "coding") {
    if (/claude-sonnet-5-5|claude-opus-5-5|gpt-6\.2-sol|gpt-6\.1-sol|deepseek/.test(lowerId)) {
      score += 26;
      reasons.push("strong coding benchmark profile");
    } else if (/claude-|gpt-6|grok-4/.test(lowerId)) {
      score += 16;
    }
  } else if (params.task === "reasoning") {
    if (/opus-5-5|fable-5|gpt-6\.2|gemini-4-carbon|grok-4\.5|grok-4\.6/.test(lowerId)) {
      score += 26;
    }
  } else if (params.task === "fast_cheap") {
    if (/flash|hydrogen|sonnet-5-5|grok-4\.7/.test(lowerId)) {
      score += 22;
      reasons.push("fast/efficient model family");
    }
  }

  if (model.pricing.effectiveCacheDiscountPct && model.pricing.effectiveCacheDiscountPct >= 50) {
    score += 8;
    reasons.push(`${model.pricing.effectiveCacheDiscountPct}% prompt cache discount`);
  }

  if (price !== null) {
    if (params.budget === "low" || params.task === "fast_cheap") {
      score += Math.max(0, 45 - price * 60);
      if (price <= 0.25) reasons.push(`low blended token cost ($${formatPrice(price)}/1M)`);
    } else if (params.budget === "balanced") {
      score += Math.max(0, 22 - price * 12);
    } else {
      // Premium favours high-capability tiers lightly penalized only at extreme cost.
      score += Math.min(18, price * 8);
    }
  }

  if (supportsMessagesOnly(model)) {
    reasons.push("uses /v1/messages endpoint (auto-routed by MCP server)");
  }

  return { score, reasons };
}

const CatalogModelSummarySchema = z.object({
  id: z.string(),
  name: z.string(),
  vendor: z.string(),
  category: z.enum(["llm", "image"]),
  contextWindow: z.number().nullable(),
  maxOutputTokens: z.number().nullable(),
  capabilities: z.array(z.string()),
  endpoints: z.array(z.string()),
  pricing: z.object({
    currency: z.string(),
    inputPer1M: z.number().nullable(),
    outputPer1M: z.number().nullable(),
    cachedInputPer1M: z.number().nullable(),
    imagePerGeneration: z.number().nullable(),
    effectiveCacheDiscountPct: z.number().nullable(),
  }),
});

export function registerCatalogTools(server: McpServer, catalogService: CatalogService): void {
  server.registerTool(
    "normahub_list_models",
    {
      title: "List NormaHub Models",
      description:
        "Browse the live NormaHub model catalog (25+ LLM and image models) with pricing, context limits, capabilities, filtering, sorting, and pagination. Read-only and free.",
      inputSchema: z.strictObject({
        category: z.enum(["llm", "image"]).optional().describe("Filter by model category."),
        vendor: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Case-insensitive vendor filter, e.g. Anthropic, OpenAI, Google, xAI, DeepSeek.",
          ),
        search: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Substring search matched against model ID, display name, or vendor."),
        endpoint: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter models supporting a specific API endpoint, e.g. /v1/messages."),
        max_input_price: z
          .number()
          .nonnegative()
          .optional()
          .describe(
            "Include only LLM models whose input price per 1M tokens is <= this USD threshold.",
          ),
        sort: z
          .enum(["vendor", "price_asc", "price_desc", "context_desc"])
          .optional()
          .describe("Sort order (default: vendor)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Max models returned (1..100, default 50)."),
        offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
        refresh: z
          .boolean()
          .optional()
          .describe("Force a fresh live catalog fetch instead of using cache."),
      }),
      outputSchema: z.object({
        source: z.enum(["live", "bundled"]),
        fetchedAt: z.string(),
        updatedAt: z.string().optional(),
        warning: z.string().optional(),
        totalMatching: z.number().int(),
        returnedCount: z.number().int(),
        offset: z.number().int(),
        limit: z.number().int(),
        hasMore: z.boolean(),
        models: z.array(CatalogModelSummarySchema),
      }),
      annotations: {
        title: "List NormaHub Models",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const catalog = await catalogService.getCatalog({
          forceRefresh: args.refresh ?? false,
          signal: extra.signal,
        });

        let filtered = catalog.models;
        if (args.category) {
          filtered = filtered.filter((m) => m.category === args.category);
        }
        if (args.vendor) {
          const v = args.vendor.trim().toLowerCase();
          filtered = filtered.filter((m) => m.vendor.toLowerCase().includes(v));
        }
        if (args.search) {
          const q = args.search.trim().toLowerCase();
          filtered = filtered.filter(
            (m) =>
              m.id.toLowerCase().includes(q) ||
              m.name.toLowerCase().includes(q) ||
              m.vendor.toLowerCase().includes(q),
          );
        }
        if (args.endpoint) {
          const ep = args.endpoint.trim().toLowerCase();
          filtered = filtered.filter((m) => m.endpoints.some((e) => e.toLowerCase().includes(ep)));
        }
        if (args.max_input_price !== undefined) {
          const threshold = args.max_input_price;
          filtered = filtered.filter(
            (m) =>
              m.category === "llm" &&
              m.pricing.inputPer1M !== null &&
              m.pricing.inputPer1M <= threshold,
          );
        }

        const sortMode = args.sort ?? "vendor";
        const sorted = [...filtered].sort((a, b) => {
          if (sortMode === "price_asc" || sortMode === "price_desc") {
            const pa = blendedPricePer1M(a);
            const pb = blendedPricePer1M(b);
            if (pa === null && pb === null) return a.id.localeCompare(b.id);
            if (pa === null) return 1;
            if (pb === null) return -1;
            return sortMode === "price_asc" ? pa - pb : pb - pa;
          }
          if (sortMode === "context_desc") {
            return (b.contextWindow ?? 0) - (a.contextWindow ?? 0) || a.id.localeCompare(b.id);
          }
          return a.vendor.localeCompare(b.vendor) || a.id.localeCompare(b.id);
        });

        const offset = args.offset ?? 0;
        const limit = args.limit ?? 50;
        const page = sorted.slice(offset, offset + limit);
        const hasMore = offset + page.length < sorted.length;

        const lines = [
          `NormaHub catalog (${catalog.source}, ${sorted.length} matching, showing ${page.length} from offset ${offset}):`,
          ...page.map((m) => {
            if (m.category === "image") {
              return `- ${m.id} (${m.vendor}, image): $${formatPrice(m.pricing.imagePerGeneration)}/img`;
            }
            const cacheStr =
              m.pricing.effectiveCacheDiscountPct !== null
                ? `, cache -${m.pricing.effectiveCacheDiscountPct}%`
                : "";
            const epNote = supportsMessagesOnly(m) ? " [/v1/messages]" : "";
            return `- ${m.id} (${m.vendor}, ctx ${m.contextWindow ?? "?"}): $${formatPrice(m.pricing.inputPer1M)}/$${formatPrice(m.pricing.outputPer1M)} per 1M${cacheStr}${epNote}`;
          }),
        ];
        if (catalog.warning) {
          lines.push("", `Warning: ${catalog.warning}`);
        }

        const structuredContent = {
          source: catalog.source,
          fetchedAt: catalog.fetchedAt,
          updatedAt: catalog.updatedAt,
          warning: catalog.warning,
          totalMatching: sorted.length,
          returnedCount: page.length,
          offset,
          limit,
          hasMore,
          models: page.map((m) => ({
            id: m.id,
            name: m.name,
            vendor: m.vendor,
            category: m.category,
            contextWindow: m.contextWindow,
            maxOutputTokens: m.maxOutputTokens,
            capabilities: m.capabilities,
            endpoints: m.endpoints,
            pricing: {
              currency: m.pricing.currency,
              inputPer1M: m.pricing.inputPer1M,
              outputPer1M: m.pricing.outputPer1M,
              cachedInputPer1M: m.pricing.cachedInputPer1M,
              imagePerGeneration: m.pricing.imagePerGeneration,
              effectiveCacheDiscountPct: m.pricing.effectiveCacheDiscountPct,
            },
          })),
        };

        return {
          content: [{ type: "text" as const, text: lines.join("\n") }],
          structuredContent,
        };
      } catch (error) {
        return toToolErrorResult(error);
      }
    },
  );

  server.registerTool(
    "normahub_recommend_model",
    {
      title: "Recommend NormaHub Model",
      description:
        "Cost- and capability-aware router over the live NormaHub catalog. Recommends the best models for coding, reasoning, fast_cheap, long_context, general, or image workloads.",
      inputSchema: z.strictObject({
        task: z
          .enum(["coding", "reasoning", "fast_cheap", "long_context", "general", "image"])
          .optional()
          .describe("Target workload profile (default: general)."),
        budget: z
          .enum(["low", "balanced", "premium"])
          .optional()
          .describe("Cost sensitivity tier (default: balanced)."),
        min_context_tokens: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Minimum required context window in tokens (for LLM tasks)."),
        require_caching: z
          .boolean()
          .optional()
          .describe("Require a positive prompt-caching discount."),
        preferred_vendor: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe(
            "Vendor to prioritize in ranking (e.g. Anthropic, OpenAI, DeepSeek, Google, xAI).",
          ),
        top_k: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("Number of candidates to return (1..5, default 3)."),
      }),
      outputSchema: z.object({
        source: z.enum(["live", "bundled"]),
        task: z.enum(["coding", "reasoning", "fast_cheap", "long_context", "general", "image"]),
        budget: z.enum(["low", "balanced", "premium"]),
        recommendations: z.array(
          z.object({
            rank: z.number().int(),
            id: z.string(),
            name: z.string(),
            vendor: z.string(),
            category: z.enum(["llm", "image"]),
            score: z.number(),
            contextWindow: z.number().nullable(),
            inputPer1M: z.number().nullable(),
            outputPer1M: z.number().nullable(),
            imagePerGeneration: z.number().nullable(),
            effectiveCacheDiscountPct: z.number().nullable(),
            endpoints: z.array(z.string()),
            reasons: z.array(z.string()),
          }),
        ),
      }),
      annotations: {
        title: "Recommend NormaHub Model",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const task = args.task ?? "general";
        const budget = args.budget ?? "balanced";
        const topK = args.top_k ?? 3;
        const catalog = await catalogService.getCatalog({ signal: extra.signal });

        const targetCategory = task === "image" ? "image" : "llm";
        let candidates = catalog.models.filter((m) => m.category === targetCategory);

        if (args.min_context_tokens !== undefined && targetCategory === "llm") {
          const minCtx = args.min_context_tokens;
          candidates = candidates.filter((m) => (m.contextWindow ?? 0) >= minCtx);
        }

        if (args.require_caching) {
          candidates = candidates.filter(
            (m) =>
              m.pricing.effectiveCacheDiscountPct !== null &&
              m.pricing.effectiveCacheDiscountPct > 0,
          );
        }

        const ranked = candidates
          .map((model) => {
            const { score, reasons } = scoreModelForRecommendation(model, {
              task,
              budget,
              preferredVendor: args.preferred_vendor,
            });
            return { model, score, reasons };
          })
          .sort((a, b) => b.score - a.score || a.model.id.localeCompare(b.model.id))
          .slice(0, topK);

        const recommendations = ranked.map((entry, idx) => ({
          rank: idx + 1,
          id: entry.model.id,
          name: entry.model.name,
          vendor: entry.model.vendor,
          category: entry.model.category,
          score: Math.round(entry.score * 100) / 100,
          contextWindow: entry.model.contextWindow,
          inputPer1M: entry.model.pricing.inputPer1M,
          outputPer1M: entry.model.pricing.outputPer1M,
          imagePerGeneration: entry.model.pricing.imagePerGeneration,
          effectiveCacheDiscountPct: entry.model.pricing.effectiveCacheDiscountPct,
          endpoints: entry.model.endpoints,
          reasons: entry.reasons,
        }));

        const textLines =
          recommendations.length === 0
            ? [
                `No ${targetCategory} models matched all constraints (min_context_tokens=${args.min_context_tokens ?? "any"}, require_caching=${Boolean(args.require_caching)}).`,
              ]
            : [
                `Top ${recommendations.length} recommendation(s) for \`${task}\` (budget: \`${budget}\`, source: ${catalog.source}):`,
                "",
                "| # | Model | Vendor | Context | Price | Notes |",
                "| ---: | :--- | :--- | ---: | :--- | :--- |",
                ...recommendations.map((r) => {
                  const ctxStr =
                    r.contextWindow === null
                      ? "-"
                      : r.contextWindow >= 1_000_000
                        ? "1M"
                        : `${Math.round(r.contextWindow / 1000)}K`;
                  const priceStr =
                    r.category === "image"
                      ? `$${formatPrice(r.imagePerGeneration)}/img`
                      : `$${formatPrice(r.inputPer1M)} / $${formatPrice(r.outputPer1M)} per 1M`;
                  const reasonStr = r.reasons.length > 0 ? r.reasons.join("; ") : "-";
                  return `| ${r.rank} | \`${r.id}\` | ${r.vendor} | ${ctxStr} | ${priceStr} | ${reasonStr} |`;
                }),
              ];

        return {
          content: [{ type: "text" as const, text: textLines.join("\n") }],
          structuredContent: {
            source: catalog.source,
            task,
            budget,
            recommendations,
          },
        };
      } catch (error) {
        return toToolErrorResult(error);
      }
    },
  );

  server.registerTool(
    "normahub_estimate_cost",
    {
      title: "Estimate Request Cost",
      description:
        "Estimate USD cost before making API calls using live NormaHub pricing. Supports uncached/cached LLM tokens and per-image generation multipliers across multiple requests. Read-only and free.",
      inputSchema: z.strictObject({
        model: z.string().min(1).max(128).describe("Exact NormaHub model ID."),
        input_tokens: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Total input tokens per request (default 1000)."),
        cached_input_tokens: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Portion of input_tokens served from prompt cache (must be <= input_tokens, default 0).",
          ),
        output_tokens: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Output tokens per request (default 500)."),
        images: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Images generated per request (default 1)."),
        requests: z
          .number()
          .int()
          .min(1)
          .max(1_000_000)
          .optional()
          .describe("Number of requests to project (default 1)."),
      }),
      outputSchema: z.object({
        model: z.string(),
        category: z.enum(["llm", "image"]),
        currency: z.string(),
        requests: z.number().int(),
        perRequestUsd: z.number().nullable(),
        totalUsd: z.number().nullable(),
        effectiveCacheDiscountPct: z.number().nullable(),
        note: z.string(),
      }),
      annotations: {
        title: "Estimate Request Cost",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => {
      try {
        const inputTokens = args.input_tokens ?? 1_000;
        const cachedInputTokens = args.cached_input_tokens ?? 0;
        const outputTokens = args.output_tokens ?? 500;
        const images = args.images ?? 1;
        const requests = args.requests ?? 1;

        if (cachedInputTokens > inputTokens) {
          return toToolErrorResult(
            new Error(
              `cached_input_tokens (${cachedInputTokens}) cannot exceed input_tokens (${inputTokens}).`,
            ),
          );
        }

        const catalog = await catalogService.getCatalog({ signal: extra.signal });
        const model = resolveModel(catalog, args.model);
        const calc = computeCostEstimate(model, {
          inputTokens,
          cachedInputTokens,
          outputTokens,
          images,
          requests,
        });

        const totalStr = calc.totalUsd === null ? "n/a" : `$${calc.totalUsd.toFixed(6)}`;
        const perReqStr = calc.perRequestUsd === null ? "n/a" : `$${calc.perRequestUsd.toFixed(6)}`;
        const cachePct = model.pricing.effectiveCacheDiscountPct;
        const summaryText = [
          `| Metric | Value |`,
          `| :--- | :--- |`,
          `| Model | \`${model.id}\` (${model.category}, ${model.pricing.currency}) |`,
          `| Per request | **${perReqStr}** |`,
          `| Total (${requests} req) | **${totalStr}** |`,
          `| Prompt cache discount | ${cachePct === null ? "n/a" : `${cachePct}%`} |`,
          `| Breakdown | ${calc.note} |`,
        ].join("\n");

        return {
          content: [
            {
              type: "text" as const,
              text: summaryText,
            },
          ],
          structuredContent: {
            model: model.id,
            category: model.category,
            currency: model.pricing.currency,
            requests,
            perRequestUsd: calc.perRequestUsd,
            totalUsd: calc.totalUsd,
            effectiveCacheDiscountPct: model.pricing.effectiveCacheDiscountPct,
            note: calc.note,
          },
        };
      } catch (error) {
        return toToolErrorResult(error);
      }
    },
  );
}
