import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fetchExternalPositions, fetchVaultState, fetchDenominationAssetInfo, bigintToFloat } from "../api.js";
import { VAULT_PROXY } from "../config.js";
import type { ExternalPosition } from "../types.js";
import { formatUsd } from "../formatters.js";

function formatExternalPositions(positions: ExternalPosition[]): string {
  const totalValue = positions.reduce((sum, p) => sum + p.totalValueUsd, 0);
  const lines: string[] = [
    `=== External Positions ===`,
    `Vault: ${VAULT_PROXY}`,
    `Active positions: ${positions.length}`,
    `Total value: ${formatUsd(totalValue)}`,
    ``,
  ];

  for (const pos of positions) {
    lines.push(`--- ${pos.typeName} ---`);
    lines.push(`  Contract: ${pos.address}`);
    lines.push(`  Type ID: ${pos.typeId}`);

    if (pos.managedAssets.length === 0) {
      lines.push(`  Managed assets: (none — position is empty)`);
    } else {
      lines.push(`  Managed assets:`);
      for (const asset of pos.managedAssets) {
        const amount = bigintToFloat(asset.amount, asset.decimals);
        const amtStr = amount >= 1
          ? amount.toLocaleString("en-US", { maximumFractionDigits: 2 })
          : amount.toFixed(6);
        const valStr = asset.valueUsd != null ? formatUsd(asset.valueUsd) : "unpriced";
        const priceStr = asset.priceUsd != null ? `@ ${formatUsd(asset.priceUsd)}` : "";
        lines.push(`    ${asset.symbol} (${asset.address})`);
        lines.push(`      Amount: ${amtStr}`);
        lines.push(`      Value: ${valStr} ${priceStr}`);
      }
    }
    lines.push(`  Position value: ${formatUsd(pos.totalValueUsd)}`);
    lines.push(``);
  }

  return lines.join("\n");
}

function formatExternalPositionHints(positions: ExternalPosition[], gavUsd: number | null): string[] {
  const hints: string[] = [];
  const totalExtValue = positions.reduce((sum, p) => sum + p.totalValueUsd, 0);

  // vlCVX / Convex position insight
  const convex = positions.find((p) => p.typeName.includes("Convex"));
  if (convex && convex.totalValueUsd > 0) {
    hints.push(
      `ConvexVotingPosition holds ${formatUsd(convex.totalValueUsd)} in vlCVX. ` +
      `These are vote-locked CVX tokens used for Curve gauge voting and bribe revenue. ` +
      `vlCVX has a 16-week + 1 epoch lock period — this capital is illiquid until unlock.`
    );
  }

  // GAV coverage
  if (gavUsd != null && gavUsd > 0 && totalExtValue > 0) {
    const extPct = (totalExtValue / gavUsd) * 100;
    if (extPct > 50) {
      hints.push(
        `External positions represent ~${extPct.toFixed(0)}% of GAV. ` +
        `The majority of vault value is NOT in tracked ERC-20 tokens but in DeFi protocol positions.`
      );
    }
  }

  // Empty positions
  const empty = positions.filter((p) => p.managedAssets.length === 0);
  if (empty.length > 0) {
    hints.push(
      `${empty.length} external position(s) have no managed assets (empty). ` +
      `These may be inactive or previously used positions that haven't been removed.`
    );
  }

  // Unpriced assets
  const unpriced = positions.flatMap((p) =>
    p.managedAssets.filter((a) => a.priceUsd == null && a.amount > 0n)
  );
  if (unpriced.length > 0) {
    hints.push(
      `${unpriced.length} external position asset(s) could not be priced via DefiLlama. ` +
      `Actual external position value may be higher than reported.`
    );
  }

  return hints;
}

export function register(server: McpServer): void {
  server.tool(
    "get_external_positions",
    `Get external DeFi positions held by the Finanzgoblin Enzyme vault.

External positions represent capital deployed into DeFi protocols (Convex vlCVX,
Aave lending, Uniswap V3 LP, etc.) that are NOT captured by getTrackedAssets().

Reads active external positions from on-chain (getActiveExternalPositions on VaultProxy),
then calls getManagedAssets() on each position contract to get underlying assets and amounts.
USD prices fetched via DefiLlama.

This is critical for understanding the full vault portfolio — external positions often
represent the majority of the vault's GAV. The tracked assets (get_vault_portfolio) only
show ERC-20 tokens held directly, missing the DeFi positions entirely.

Known position types in this vault:
- ConvexVotingPosition (vlCVX) — vote-locked CVX for Curve governance and bribe revenue
- UniswapV3Liquidity — concentrated liquidity positions
- AaveV2Debt — Aave lending/borrowing positions

Use get_vault_portfolio for tracked ERC-20 assets.
Use get_vault_details for the on-chain GAV (includes both tracked + external).`,
    {},
    async () => {
      try {
        const [positions, state, denomInfo] = await Promise.all([
          fetchExternalPositions(),
          fetchVaultState(),
          fetchDenominationAssetInfo(),
        ]);

        const gavUsd = denomInfo.priceUsd != null
          ? bigintToFloat(state.gav, denomInfo.decimals) * denomInfo.priceUsd
          : null;

        const hints = formatExternalPositionHints(positions, gavUsd);
        const text = [
          formatExternalPositions(positions),
          ...(hints.length > 0
            ? ["--- Observations ---", ...hints.map((h) => `• ${h}`), ""]
            : []),
          "Dissolution condition: External position values depend on getManagedAssets() " +
          "reporting accurate data. Some position types may not fully report all value " +
          "(e.g., unclaimed rewards, pending unlocks). USD prices from DefiLlama may " +
          "differ from Enzyme's internal oracle valuation used for GAV.",
          "",
          "--- Next Steps ---",
          "• get_vault_portfolio — tracked ERC-20 assets (the other half of the portfolio)",
          "• get_vault_details — on-chain GAV (combines tracked + external)",
          "• get_vault_activities — recent trades and position changes",
        ].join("\n");

        return { content: [{ type: "text" as const, text }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [{ type: "text" as const, text: `Error fetching external positions: ${msg}` }],
          isError: true,
        };
      }
    }
  );
}
