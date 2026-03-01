import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  fetchVaultState,
  fetchAllTrackedAssets,
  fetchTokenPrices,
  fetchDenominationAssetInfo,
  bigintToFloat,
} from "../api.js";
import type { PortfolioSnapshot } from "../types.js";
import {
  formatPortfolio,
  formatPortfolioHints,
  dissolutionCondition,
  nextSteps,
} from "../formatters.js";

export function register(server: McpServer): void {
  server.tool(
    "get_vault_portfolio",
    `Get current portfolio holdings of the Finanzgoblin Enzyme vault with USD values.

Reads tracked assets from on-chain (getTrackedAssets → balanceOf per asset),
then fetches USD prices via DefiLlama. Returns per-asset breakdown sorted by value.

Important limitations:
- Only tracks ERC-20 assets returned by getTrackedAssets(). External positions
  (Aave deposits, Compound lending, Uniswap V3 LP, etc.) are NOT included here.
- LP tokens and exotic DeFi tokens may not have DefiLlama prices — shown as "unpriced."
- The total value shown may be LOWER than the on-chain GAV because GAV uses Enzyme's
  internal oracle, while this tool uses DefiLlama's market prices.

Use get_vault_details for the on-chain GAV (Enzyme's own valuation).
Use get_vault_activities to understand recent trades that shaped this portfolio.`,
    {},
    async () => {
      try {
        const [state, denomInfo, assets] = await Promise.all([
          fetchVaultState(),
          fetchDenominationAssetInfo(),
          fetchAllTrackedAssets(),
        ]);

        // Fetch USD prices for all tracked assets
        const addresses = assets.map((a) => a.address);
        const prices = await fetchTokenPrices(addresses);

        // Assign prices and compute values
        const unpricedAssets: string[] = [];
        let totalValueUsd = 0;

        for (const asset of assets) {
          const price = prices.get(asset.address.toLowerCase());
          if (price != null) {
            asset.priceUsd = price;
            asset.valueUsd = bigintToFloat(asset.balance, asset.decimals) * price;
            totalValueUsd += asset.valueUsd;
          } else {
            if (asset.balance > 0n) {
              unpricedAssets.push(asset.address);
            }
          }
        }

        const snapshot: PortfolioSnapshot = {
          vaultAddress: state.name,
          timestamp: Math.floor(Date.now() / 1000),
          assets,
          totalValueUsd,
          unpricedAssets,
          gavDenominated: bigintToFloat(state.gav, denomInfo.decimals),
          sharePrice: bigintToFloat(state.grossShareValue, denomInfo.decimals),
        };

        const hints = formatPortfolioHints(snapshot);
        const text = [
          formatPortfolio(snapshot),
          "",
          ...(hints.length > 0
            ? ["--- Observations ---", ...hints.map((h) => `• ${h}`), ""]
            : []),
          dissolutionCondition("get_vault_portfolio"),
          nextSteps("get_vault_portfolio"),
        ].join("\n");

        return { content: [{ type: "text" as const, text }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text" as const, text: `Error fetching portfolio: ${msg}` }],
          isError: true,
        };
      }
    }
  );
}
