import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { NormaHubClient } from "../client/index.js";
import { toToolErrorResult } from "../errors.js";

export function registerAccountTools(server: McpServer, client: NormaHubClient): void {
  server.registerTool(
    "normahub_get_balance",
    {
      title: "Check NormaHub Account",
      description:
        "Verify NORMAHUB_API_KEY validity and retrieve account balance when exposed by the gateway (falls back cleanly to authenticated /v1/models verification).",
      inputSchema: z.strictObject({}),
      outputSchema: z.object({
        authenticated: z.boolean(),
        verificationSource: z.enum(["balance_endpoint", "models_endpoint"]),
        balance: z.number().optional(),
        currency: z.string().optional(),
        activeModelsCount: z.number().int().optional(),
        requestId: z.string().optional(),
        note: z.string(),
      }),
      annotations: {
        title: "Check NormaHub Account",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (_args, extra) => {
      try {
        const status = await client.getAccountStatus(extra.signal);
        const parts = [`API key status: authenticated (${status.verificationSource}).`];
        if (status.balance !== undefined) {
          parts.push(`Balance: ${status.balance}${status.currency ? ` ${status.currency}` : ""}.`);
        }
        if (status.activeModelsCount !== undefined) {
          parts.push(`Accessible models: ${status.activeModelsCount}.`);
        }
        parts.push(status.note);

        return {
          content: [{ type: "text" as const, text: parts.join(" ") }],
          structuredContent: {
            authenticated: status.authenticated,
            verificationSource: status.verificationSource,
            balance: status.balance,
            currency: status.currency,
            activeModelsCount: status.activeModelsCount,
            requestId: status.requestId,
            note: status.note,
          },
        };
      } catch (error) {
        return toToolErrorResult(error);
      }
    },
  );
}
