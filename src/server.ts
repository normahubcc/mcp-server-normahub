import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CatalogService } from "./catalog/index.js";
import { NormaHubClient } from "./client/index.js";
import { loadConfig, type NormaHubConfig } from "./config.js";
import { registerPrompts } from "./prompts/index.js";
import { registerResources } from "./resources/index.js";
import { registerAccountTools } from "./tools/account.js";
import { registerCatalogTools } from "./tools/catalog.js";
import { registerChatTools } from "./tools/chat.js";
import { registerImageTools } from "./tools/image.js";
import { SERVER_NAME, VERSION } from "./version.js";

export const TOOL_NAMES = [
  "normahub_list_models",
  "normahub_recommend_model",
  "normahub_estimate_cost",
  "normahub_prompt_model",
  "normahub_compare_models",
  "normahub_generate_image",
  "normahub_get_balance",
] as const;

export const SERVER_INFO = {
  name: SERVER_NAME,
  version: VERSION,
  tools: TOOL_NAMES.length,
} as const;

export interface CreateServerDeps {
  config?: NormaHubConfig;
  client?: NormaHubClient;
  catalog?: CatalogService;
}

export function createNormaHubServer(deps: CreateServerDeps = {}): McpServer {
  const config = deps.config ?? loadConfig();
  const catalog =
    deps.catalog ??
    new CatalogService({
      catalogUrl: config.catalogUrl,
      offline: config.offline,
    });
  const client = deps.client ?? new NormaHubClient(config);

  const server = new McpServer({
    name: SERVER_NAME,
    version: VERSION,
  });

  registerCatalogTools(server, catalog);
  registerChatTools(server, { config, client, catalog });
  registerImageTools(server, { config, client, catalog });
  registerAccountTools(server, client);
  registerResources(server, { catalog, client });
  registerPrompts(server, catalog);

  return server;
}
