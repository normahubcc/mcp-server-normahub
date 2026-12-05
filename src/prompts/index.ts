import { completable } from "@modelcontextprotocol/sdk/server/completable.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type CatalogModel, type CatalogService, formatPrice } from "../catalog/index.js";

async function completeLlmModels(
  catalogService: CatalogService,
  value: string | undefined,
  allowCommaList = false,
): Promise<string[]> {
  const catalog = await catalogService.getCatalog();
  const ids = catalog.models.filter((m) => m.category === "llm").map((m) => m.id);
  const raw = value ?? "";

  let prefix = "";
  let token = raw.trim().toLowerCase();
  if (allowCommaList && raw.includes(",")) {
    const parts = raw.split(",");
    const selected = parts
      .slice(0, -1)
      .map((s) => s.trim())
      .filter(Boolean);
    prefix = selected.length > 0 ? `${selected.join(", ")}, ` : "";
    token = (parts.at(-1) ?? "").trim().toLowerCase();
  }

  const matches = !token
    ? ids.slice(0, 50)
    : [
        ...ids.filter((id) => id.toLowerCase().startsWith(token)),
        ...ids.filter(
          (id) => !id.toLowerCase().startsWith(token) && id.toLowerCase().includes(token),
        ),
      ].slice(0, 50);

  return prefix ? matches.map((id) => `${prefix}${id}`) : matches;
}

function pickDiverseModels(llms: readonly CatalogModel[], count: number): CatalogModel[] {
  const priorityOrder = [
    "claude-sonnet-5-5",
    "gpt-6.2-sol",
    "grok-4.7",
    "deepseek-v4.1-flash-1017",
    "gemini-4-carbon",
    "claude-opus-5-5",
  ];
  const chosen: CatalogModel[] = [];
  const seenVendors = new Set<string>();

  for (const preferredId of priorityOrder) {
    if (chosen.length >= count) break;
    const match = llms.find((m) => m.id === preferredId);
    if (match && !seenVendors.has(match.vendor)) {
      chosen.push(match);
      seenVendors.add(match.vendor);
    }
  }

  for (const model of llms) {
    if (chosen.length >= count) break;
    if (!seenVendors.has(model.vendor)) {
      chosen.push(model);
      seenVendors.add(model.vendor);
    }
  }

  return chosen;
}

function makeDynamicCodeFence(code: string): string {
  const runs = code.match(/`+/g) ?? [];
  const maxLen = runs.reduce((max, run) => Math.max(max, run.length), 2);
  return "`".repeat(maxLen + 1);
}

export function registerPrompts(server: McpServer, catalogService: CatalogService): void {
  server.registerPrompt(
    "second_opinion",
    {
      title: "Multi-Model Second Opinion",
      description:
        "Compare answers across distinct AI vendors from the live NormaHub catalog using normahub_compare_models.",
      argsSchema: {
        question: z
          .string()
          .min(1)
          .max(32_000)
          .describe("The question, trade-off, or design decision to evaluate."),
        models: completable(
          z
            .string()
            .max(2_000)
            .optional()
            .describe(
              "Optional comma-separated model IDs (defaults to diverse live catalog models).",
            ),
          async (value) => completeLlmModels(catalogService, value, true),
        ),
      },
    },
    async (args, extra) => {
      const catalog = await catalogService.getCatalog({ signal: extra.signal });
      const llms = catalog.models.filter((m) => m.category === "llm");
      const suggested = pickDiverseModels(llms, 3);
      const parsedList = args.models
        ? args.models
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : [];
      const requestedList = parsedList.length > 0 ? parsedList : suggested.map((m) => m.id);

      const priceNotes = suggested
        .map(
          (m) =>
            `- ${m.id} (${m.vendor}): $${formatPrice(m.pricing.inputPer1M)}/$${formatPrice(m.pricing.outputPer1M)} per 1M tokens`,
        )
        .join("\n");

      return {
        description: "Compare distinct LLM perspectives via normahub_compare_models.",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Get an independent multi-model second opinion on the following question using the \`normahub_compare_models\` tool.`,
                "",
                `Target models: ${requestedList.join(", ")}`,
                "",
                `Live catalog reference (${catalog.source}):`,
                priceNotes,
                "",
                `Question:`,
                args.question,
                "",
                `Synthesize agreements, key disagreements, blind spots, and cost/latency differences.`,
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "review_code",
    {
      title: "Cross-Model Code Review",
      description:
        "Run a focused security, correctness, and maintainability review using a top live NormaHub coding model.",
      argsSchema: {
        code: z.string().min(1).max(120_000).describe("Source code snippet or diff to review."),
        language: z
          .string()
          .max(64)
          .optional()
          .describe("Programming language or runtime context."),
        focus: z
          .string()
          .max(256)
          .optional()
          .describe("Focus area, e.g. security, concurrency, performance."),
        model: completable(
          z.string().max(128).optional().describe("Optional NormaHub model ID override."),
          async (value) => completeLlmModels(catalogService, value),
        ),
      },
    },
    async (args, extra) => {
      const catalog = await catalogService.getCatalog({ signal: extra.signal });
      const llms = catalog.models.filter((m) => m.category === "llm");
      const requestedModel = args.model?.trim();
      if (requestedModel && !llms.some((m) => m.id === requestedModel)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Unknown LLM model "${requestedModel}" for review_code.`,
        );
      }
      const chosen =
        (requestedModel ? llms.find((m) => m.id === requestedModel) : undefined) ||
        llms.find((m) => m.id === "claude-sonnet-5-5") ||
        llms.find((m) => m.id === "claude-opus-5-5") ||
        llms[0];

      const modelLine = chosen
        ? `${chosen.id} (${chosen.vendor}, live price $${formatPrice(chosen.pricing.inputPer1M)}/$${formatPrice(chosen.pricing.outputPer1M)} per 1M)`
        : "claude-sonnet-5-5";
      const fence = makeDynamicCodeFence(args.code);
      const safeLang = (args.language ?? "").replace(/[`\r\n]/g, "").trim();

      return {
        description: "Cross-model code review template powered by live catalog pricing.",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Use \`normahub_prompt_model\` with model \`${chosen?.id ?? "claude-sonnet-5-5"}\` (${modelLine}) to review this code.`,
                `Language: ${args.language ?? "auto-detect"}`,
                `Focus: ${args.focus ?? "security, correctness, edge cases, and resource leaks"}`,
                "",
                "Report findings ranked by severity (Critical / High / Medium / Low) with concrete fixes.",
                "",
                `${fence}${safeLang}`,
                args.code,
                fence,
              ].join("\n"),
            },
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "cost_optimize_route",
    {
      title: "Cost-Optimize Model Routing",
      description:
        "Analyze live NormaHub pricing tiers to pick the most cost-effective model for a workload.",
      argsSchema: {
        workload: z
          .string()
          .min(1)
          .max(16_000)
          .describe("Description of the production workload, latency target, and quality needs."),
        monthly_requests: z
          .string()
          .max(64)
          .optional()
          .describe("Estimated monthly request volume, e.g. 100000."),
      },
    },
    async (args, extra) => {
      const catalog = await catalogService.getCatalog({ signal: extra.signal });
      const pricedLlms = catalog.models
        .filter((m) => m.category === "llm" && m.pricing.inputPer1M !== null)
        .sort((a, b) => (a.pricing.inputPer1M ?? 999) - (b.pricing.inputPer1M ?? 999));

      const cheapest = pricedLlms.slice(0, 3);
      const flagship = [...pricedLlms]
        .filter((m) => /opus|sonnet-5-5|gpt-6|gemini-4-carbon|fable/.test(m.id))
        .slice(0, 3);

      const budgetLines = cheapest
        .map(
          (m) =>
            `- ${m.id} (${m.vendor}): $${formatPrice(m.pricing.inputPer1M)}/$${formatPrice(m.pricing.outputPer1M)} per 1M`,
        )
        .join("\n");
      const flagshipLines = flagship
        .map(
          (m) =>
            `- ${m.id} (${m.vendor}): $${formatPrice(m.pricing.inputPer1M)}/$${formatPrice(m.pricing.outputPer1M)} per 1M`,
        )
        .join("\n");

      return {
        description: "Select and cost-project the best NormaHub model tier using live pricing.",
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: [
                `Design a cost-optimal NormaHub model routing plan using \`normahub_recommend_model\` and \`normahub_estimate_cost\`.`,
                "",
                `Workload: ${args.workload}`,
                `Estimated monthly requests: ${args.monthly_requests ?? "unspecified"}`,
                "",
                `Live low-cost tier (${catalog.source}):`,
                budgetLines || "- none",
                "",
                `Live flagship tier (${catalog.source}):`,
                flagshipLines || "- none",
                "",
                "Recommend a primary model, a fallback model, prompt-caching savings, and monthly USD estimate.",
              ].join("\n"),
            },
          },
        ],
      };
    },
  );
}
