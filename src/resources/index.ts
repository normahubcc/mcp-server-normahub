import { type McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CatalogService } from "../catalog/index.js";
import type { NormaHubClient } from "../client/index.js";

export function registerResources(
  server: McpServer,
  deps: { catalog: CatalogService; client: NormaHubClient },
): void {
  server.registerResource(
    "normahub-models",
    "normahub://models",
    {
      title: "NormaHub Model Catalog",
      description:
        "Complete non-video NormaHub catalog with pricing, context limits, capabilities, and supported endpoints.",
      mimeType: "application/json",
    },
    async (_uri, extra) => {
      const catalog = await deps.catalog.getCatalog({ signal: extra.signal });
      const payload = {
        source: catalog.source,
        fetchedAt: catalog.fetchedAt,
        updatedAt: catalog.updatedAt,
        warning: catalog.warning,
        totalCount: catalog.models.length,
        models: catalog.models,
      };
      return {
        contents: [
          {
            uri: "normahub://models",
            mimeType: "application/json",
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "normahub-model-detail",
    new ResourceTemplate("normahub://models/{id}", {
      list: async (extra) => {
        const catalog = await deps.catalog.getCatalog({ signal: extra.signal });
        return {
          resources: catalog.models.map((m) => ({
            uri: `normahub://models/${encodeURIComponent(m.id)}`,
            name: m.id,
            title: m.name,
            description: `${m.vendor} (${m.category})`,
            mimeType: "application/json",
          })),
        };
      },
      complete: {
        id: async (value) => {
          const catalog = await deps.catalog.getCatalog();
          const q = value.trim().toLowerCase();
          const ids = catalog.models.map((m) => m.id);
          if (!q) return ids.slice(0, 50);
          const starts = ids.filter((id) => id.toLowerCase().startsWith(q));
          const contains = ids.filter(
            (id) => !id.toLowerCase().startsWith(q) && id.toLowerCase().includes(q),
          );
          return [...starts, ...contains].slice(0, 50);
        },
      },
    }),
    {
      title: "NormaHub Model Detail",
      description: "Detailed metadata, pricing, and supported endpoints for a single model ID.",
      mimeType: "application/json",
    },
    async (uri, variables, extra) => {
      const rawId = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      let modelId = "";
      if (rawId) {
        try {
          modelId = decodeURIComponent(rawId);
        } catch {
          throw new McpError(
            ErrorCode.InvalidParams,
            `Malformed percent-encoded model identifier "${rawId}".`,
          );
        }
      }
      const catalog = await deps.catalog.getCatalog({ signal: extra.signal });
      const model = catalog.models.find((m) => m.id === modelId);
      if (!model) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Model "${modelId}" not found in NormaHub catalog.`,
        );
      }
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: "application/json",
            text: JSON.stringify(
              {
                source: catalog.source,
                fetchedAt: catalog.fetchedAt,
                model,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    "normahub-status",
    "normahub://status",
    {
      title: "NormaHub Gateway Status",
      description:
        "Live gateway reachability check (works without NORMAHUB_API_KEY) and catalog model counts.",
      mimeType: "application/json",
    },
    async (_uri, extra) => {
      const [gateway, catalog] = await Promise.all([
        deps.client.getGatewayStatus(extra.signal),
        deps.catalog.getCatalog({ signal: extra.signal }),
      ]);
      const llmCount = catalog.models.filter((m) => m.category === "llm").length;
      const imageCount = catalog.models.filter((m) => m.category === "image").length;

      return {
        contents: [
          {
            uri: "normahub://status",
            mimeType: "application/json",
            text: JSON.stringify(
              {
                ...gateway,
                catalogSource: catalog.source,
                catalogFetchedAt: catalog.fetchedAt,
                catalogUpdatedAt: catalog.updatedAt,
                catalogWarning: catalog.warning,
                activeModelsCount: catalog.models.length,
                llmCount,
                imageCount,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
