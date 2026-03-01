import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fetchVaultState, fetchDenominationAssetInfo } from "../api.js";
import { formatVaultDetails, dissolutionCondition, nextSteps } from "../formatters.js";

export function register(server: McpServer): void {
  server.tool(
    "get_vault_details",
    `Get live on-chain vault state for the Finanzgoblin Enzyme vault (FNZGB).

Returns: vault name, symbol, GAV (gross asset value), share price, total shares,
denomination asset, tracked asset count, and owner address — all read directly
from Ethereum mainnet via raw RPC calls.

GAV and share price are in denomination asset terms. USD conversion is provided when
the denomination asset has a DefiLlama price.

Note: calcGav() and calcGrossShareValue() are not "view" functions in Enzyme v4 —
they may update cached oracle prices as a side effect. eth_call still works (no state change),
but if Enzyme's oracle reports stale prices, the values may not reflect true market prices.

Use get_vault_portfolio for a full holdings breakdown with per-asset USD values.`,
    {},
    async () => {
      try {
        const [state, denomInfo] = await Promise.all([
          fetchVaultState(),
          fetchDenominationAssetInfo(),
        ]);

        const text = [
          formatVaultDetails(state, denomInfo, denomInfo.decimals),
          "",
          dissolutionCondition("get_vault_details"),
          nextSteps("get_vault_details"),
        ].join("\n");

        return { content: [{ type: "text" as const, text }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text" as const, text: `Error fetching vault details: ${msg}` }],
          isError: true,
        };
      }
    }
  );
}
