import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type CatalogModel, type CatalogService, resolveModel } from "../catalog/index.js";
import type { NormaHubClient, TokenUsage } from "../client/index.js";
import type { NormaHubConfig } from "../config.js";
import { scrubSecrets, toToolErrorResult } from "../errors.js";
import { computeCostEstimate } from "./catalog.js";

export function computeUsageCost(model: CatalogModel, usage: TokenUsage): number | null {
  return computeCostEstimate(model, {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    images: 1,
    requests: 1,
  }).perRequestUsd;
}

const TokenUsageSchema = z.object({
  inputTokens: z.number().int(),
  cachedInputTokens: z.number().int(),
  outputTokens: z.number().int(),
  totalTokens: z.number().int(),
});

export function registerChatTools(
  server: McpServer,
  deps: { config: NormaHubConfig; client: NormaHubClient; catalog: CatalogService },
): void {
  server.registerTool(
    "normahub_prompt_model",
    {
      title: "Prompt NormaHub Model",
      description:
        "Send a prompt to any NormaHub LLM (OpenAI GPT, Anthropic Claude including /v1/messages-only claude-opus-5-5, Google Gemini, xAI Grok, DeepSeek, Qwen, GLM, Kimi). Consumes account balance.",
      inputSchema: z.strictObject({
        prompt: z.string().min(1).max(200_000).describe("User prompt sent to the target model."),
        model: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Target LLM ID (defaults to NORMAHUB_DEFAULT_MODEL or claude-sonnet-5-5)."),
        system: z.string().max(50_000).optional().describe("Optional system prompt."),
        temperature: z.number().min(0).max(2).optional().describe("Sampling temperature (0..2)."),
        max_tokens: z
          .number()
          .int()
          .min(1)
          .max(128_000)
          .optional()
          .describe("Maximum output tokens (1..128000)."),
        json_mode: z
          .boolean()
          .optional()
          .describe("Request structured JSON object output when supported."),
      }),
      outputSchema: z.object({
        model: z.string(),
        endpoint: z.enum(["/v1/chat/completions", "/v1/messages"]),
        text: z.string(),
        finishReason: z.string().nullable(),
        latencyMs: z.number().int(),
        requestId: z.string().optional(),
        usage: TokenUsageSchema,
        estimatedCostUsd: z.number().nullable(),
      }),
      annotations: {
        title: "Prompt NormaHub Model",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        const catalog = await deps.catalog.getCatalog({ signal: extra.signal });
        const targetId = args.model?.trim() || deps.config.defaultModel;
        const modelMeta = resolveModel(catalog, targetId, "llm");

        const completion = await deps.client.createTextCompletion({
          model: modelMeta.id,
          modelMeta,
          prompt: args.prompt,
          system: args.system,
          temperature: args.temperature,
          maxTokens: args.max_tokens,
          jsonMode: args.json_mode,
          signal: extra.signal,
        });

        const estimatedCostUsd = computeUsageCost(modelMeta, completion.usage);
        const costText = estimatedCostUsd === null ? "n/a" : `$${estimatedCostUsd.toFixed(6)}`;
        const summary = [
          completion.text,
          "",
          `---`,
          `model: ${completion.model} | endpoint: ${completion.endpoint} | latency: ${completion.latencyMs}ms | tokens: ${completion.usage.inputTokens} in (${completion.usage.cachedInputTokens} cached) / ${completion.usage.outputTokens} out | est. cost: ${costText}`,
        ].join("\n");

        return {
          content: [{ type: "text" as const, text: summary }],
          structuredContent: {
            model: completion.model,
            endpoint: completion.endpoint,
            text: completion.text,
            finishReason: completion.finishReason,
            latencyMs: completion.latencyMs,
            requestId: completion.requestId,
            usage: completion.usage,
            estimatedCostUsd,
          },
        };
      } catch (error) {
        return toToolErrorResult(error);
      }
    },
  );

  server.registerTool(
    "normahub_compare_models",
    {
      title: "Compare Multiple NormaHub Models",
      description:
        "Run the exact same prompt across 2 to 4 NormaHub LLMs in parallel and compare answers, latency, token usage, and estimated USD cost side-by-side. Consumes account balance.",
      inputSchema: z.strictObject({
        prompt: z
          .string()
          .min(1)
          .max(100_000)
          .describe("Shared prompt sent to every selected model."),
        models: z
          .array(z.string().min(1).max(128))
          .min(2)
          .max(4)
          .describe("2 to 4 distinct LLM model IDs to compare side-by-side."),
        system: z.string().max(50_000).optional().describe("Optional shared system prompt."),
        temperature: z.number().min(0).max(2).optional().describe("Sampling temperature (0..2)."),
        max_tokens: z
          .number()
          .int()
          .min(1)
          .max(32_000)
          .optional()
          .describe("Maximum output tokens per model (1..32000)."),
      }),
      outputSchema: z.object({
        totalEstimatedCostUsd: z.number().nullable(),
        succeededCount: z.number().int(),
        failedCount: z.number().int(),
        results: z.array(
          z.object({
            model: z.string(),
            ok: z.boolean(),
            endpoint: z.enum(["/v1/chat/completions", "/v1/messages"]).optional(),
            text: z.string().optional(),
            error: z.string().optional(),
            latencyMs: z.number().int(),
            usage: TokenUsageSchema.optional(),
            estimatedCostUsd: z.number().nullable(),
          }),
        ),
      }),
      annotations: {
        title: "Compare Multiple NormaHub Models",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        const trimmedIds = args.models.map((id) => id.trim());
        if (new Set(trimmedIds).size !== trimmedIds.length) {
          return toToolErrorResult(
            new Error("models array must contain distinct model IDs without duplicates."),
          );
        }

        const catalog = await deps.catalog.getCatalog({ signal: extra.signal });
        const resolvedModels = trimmedIds.map((id) => resolveModel(catalog, id, "llm"));

        const progressToken = extra._meta?.progressToken;
        let completed = 0;
        const total = resolvedModels.length;

        const reportProgress = async (message: string) => {
          if (progressToken === undefined) return;
          await extra
            .sendNotification({
              method: "notifications/progress",
              params: {
                progressToken,
                progress: completed,
                total,
                message,
              },
            })
            .catch(() => {});
        };

        await reportProgress(`Dispatching parallel comparison across ${total} models...`);

        const settled = await Promise.allSettled(
          resolvedModels.map(async (modelMeta) => {
            const started = Date.now();
            try {
              const res = await deps.client.createTextCompletion({
                model: modelMeta.id,
                modelMeta,
                prompt: args.prompt,
                system: args.system,
                temperature: args.temperature,
                maxTokens: args.max_tokens,
                signal: extra.signal,
              });
              const estimatedCostUsd = computeUsageCost(modelMeta, res.usage);
              return {
                model: modelMeta.id,
                ok: true as const,
                endpoint: res.endpoint,
                text: res.text,
                latencyMs: res.latencyMs,
                usage: res.usage,
                estimatedCostUsd,
              };
            } catch (error) {
              if (extra.signal.aborted) throw error;
              const message = scrubSecrets(error instanceof Error ? error.message : String(error));
              return {
                model: modelMeta.id,
                ok: false as const,
                error: message,
                latencyMs: Date.now() - started,
                estimatedCostUsd: null,
              };
            } finally {
              completed += 1;
              await reportProgress(`Completed ${completed}/${total}: ${modelMeta.id}`);
            }
          }),
        );

        if (extra.signal.aborted) {
          throw extra.signal.reason instanceof Error
            ? extra.signal.reason
            : new Error("Comparison cancelled");
        }

        const results = settled.map((item, idx) => {
          if (item.status === "fulfilled") return item.value;
          const rawReason =
            item.reason instanceof Error ? item.reason.message : String(item.reason);
          return {
            model: resolvedModels[idx]?.id ?? trimmedIds[idx] ?? "unknown",
            ok: false as const,
            error: scrubSecrets(rawReason),
            latencyMs: 0,
            estimatedCostUsd: null,
          };
        });

        const succeededCount = results.filter((r) => r.ok).length;
        const failedCount = results.length - succeededCount;

        if (succeededCount === 0) {
          const reasons = results.map((r) => `${r.model}: ${r.error ?? "failed"}`).join("; ");
          return toToolErrorResult(new Error(`All models failed during comparison: ${reasons}`));
        }

        const costs = results
          .map((r) => r.estimatedCostUsd)
          .filter((cost): cost is number => cost !== null);
        const totalEstimatedCostUsd =
          costs.length > 0
            ? Math.round(costs.reduce((sum, val) => sum + val, 0) * 1_000_000) / 1_000_000
            : null;

        const tableRows = [
          "## Side-by-Side Comparison",
          "",
          "| Model | Status | Endpoint | Latency | Tokens (in/out) | Est. Cost |",
          "| :--- | :--- | :--- | ---: | ---: | ---: |",
          ...results.map((r) => {
            const costCell =
              r.estimatedCostUsd === null ? "n/a" : `$${r.estimatedCostUsd.toFixed(6)}`;
            const tokCell = r.usage ? `${r.usage.inputTokens}/${r.usage.outputTokens}` : "-";
            const epCell = r.ok && r.endpoint ? `\`${r.endpoint}\`` : "-";
            return `| ${r.model} | ${r.ok ? "ok" : "error"} | ${epCell} | ${r.latencyMs}ms | ${tokCell} | ${costCell} |`;
          }),
        ];

        const sections = results.map((r) =>
          r.ok
            ? `### ${r.model} (\`${r.endpoint}\`, ${r.latencyMs}ms)\n\n${r.text ?? ""}`
            : `### ${r.model} (ERROR)\n\n${r.error ?? "Unknown error"}`,
        );

        const text = [
          ...tableRows,
          "",
          `Total estimated cost: ${totalEstimatedCostUsd === null ? "n/a" : `$${totalEstimatedCostUsd.toFixed(6)}`}`,
          "",
          ...sections,
        ].join("\n");

        return {
          content: [{ type: "text" as const, text }],
          structuredContent: {
            totalEstimatedCostUsd,
            succeededCount,
            failedCount,
            results,
          },
        };
      } catch (error) {
        return toToolErrorResult(error);
      }
    },
  );
}
