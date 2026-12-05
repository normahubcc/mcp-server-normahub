import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { type CatalogService, pickDefaultImageModel, resolveModel } from "../catalog/index.js";
import type { NormaHubClient } from "../client/index.js";
import type { NormaHubConfig } from "../config.js";
import { toToolErrorResult } from "../errors.js";
import { roundUsd } from "./catalog.js";

export function registerImageTools(
  server: McpServer,
  deps: { config: NormaHubConfig; client: NormaHubClient; catalog: CatalogService },
): void {
  server.registerTool(
    "normahub_generate_image",
    {
      title: "Generate Image with NormaHub",
      description:
        "Generate images using OpenAI GPT Image or xAI Grok Imagine models through NormaHub. Returns image blocks for inline base64 images or download URLs, plus actual item cost. Consumes account balance.",
      inputSchema: z.strictObject({
        prompt: z
          .string()
          .min(1)
          .max(32_000)
          .describe("Detailed text description of the image to generate."),
        model: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Optional image model ID. Defaults to flagship image model in catalog."),
        size: z
          .string()
          .regex(/^\d{2,4}x\d{2,4}$/, "size must be formatted like 1024x1024")
          .optional()
          .describe(
            "Requested dimensions WxH, e.g. 1024x1024, 1792x1024, 1024x1792 (default: 1024x1024).",
          ),
        n: z
          .number()
          .int()
          .min(1)
          .max(4)
          .optional()
          .describe("Number of images to generate (1..4, default 1)."),
        quality: z.enum(["standard", "hd", "auto"]).optional().describe("Image quality preset."),
        response_format: z
          .enum(["url", "b64_json"])
          .optional()
          .describe("Preferred response payload format."),
      }),
      outputSchema: z.object({
        model: z.string(),
        size: z.string(),
        requestedCount: z.number().int(),
        generatedCount: z.number().int(),
        latencyMs: z.number().int(),
        estimatedCostUsd: z.number().nullable(),
        items: z.array(
          z.object({
            index: z.number().int(),
            mimeType: z.string(),
            url: z.string().optional(),
            hasBase64: z.boolean(),
            revisedPrompt: z.string().optional(),
          }),
        ),
      }),
      annotations: {
        title: "Generate Image with NormaHub",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, extra) => {
      try {
        const catalog = await deps.catalog.getCatalog({ signal: extra.signal });
        const requestedModel = args.model?.trim();
        const modelMeta = requestedModel
          ? resolveModel(catalog, requestedModel, "image")
          : pickDefaultImageModel(catalog.models, deps.config.defaultImageModel);

        const size = args.size ?? "1024x1024";
        const requestedCount = args.n ?? 1;

        const generation = await deps.client.generateImage({
          model: modelMeta.id,
          prompt: args.prompt,
          size,
          n: requestedCount,
          quality: args.quality,
          responseFormat: args.response_format,
          signal: extra.signal,
        });

        const unitPrice = modelMeta.pricing.imagePerGeneration;
        const estimatedCostUsd =
          unitPrice !== null ? roundUsd(unitPrice * generation.items.length) : null;

        const lines = [
          `Generated ${generation.items.length}/${requestedCount} image(s) with ${modelMeta.id} (${size}) in ${generation.latencyMs}ms.`,
          `Estimated cost: ${estimatedCostUsd === null ? "n/a" : `$${estimatedCostUsd.toFixed(4)}`}`,
        ];

        const content: Array<
          { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
        > = [];

        const itemSummaries = generation.items.map((item, idx) => {
          if (item.url) {
            lines.push(`#${idx + 1}: ${item.url}`);
          } else {
            lines.push(`#${idx + 1}: embedded ${item.mimeType} image`);
          }
          if (item.revisedPrompt) {
            lines.push(`  revised prompt: ${item.revisedPrompt}`);
          }
          return {
            index: idx + 1,
            mimeType: item.mimeType,
            url: item.url,
            hasBase64: Boolean(item.b64Json),
            revisedPrompt: item.revisedPrompt,
          };
        });

        content.push({ type: "text" as const, text: lines.join("\n") });

        for (const item of generation.items) {
          if (item.b64Json) {
            content.push({
              type: "image" as const,
              data: item.b64Json,
              mimeType: item.mimeType,
            });
          }
        }

        return {
          content,
          structuredContent: {
            model: modelMeta.id,
            size,
            requestedCount,
            generatedCount: generation.items.length,
            latencyMs: generation.latencyMs,
            estimatedCostUsd,
            items: itemSummaries,
          },
        };
      } catch (error) {
        return toToolErrorResult(error);
      }
    },
  );
}
