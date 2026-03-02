import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  fetchVaultState,
  fetchDenominationAssetInfo,
  fetchAllTrackedAssets,
  fetchTokenPrices,
  fetchShareTransfers,
  fetchSharesBoughtEvents,
  fetchShareBalance,
  fetchCurrentBlock,
  fetchBlockTimestamp,
  fetchExternalPositions,
  bigintToFloat,
} from "../api.js";
import { BLOCKS_PER_DAY, VAULT_CREATION_BLOCK, ZERO_ADDRESS } from "../config.js";
import type { VaultActivity, TrackedAsset, ExternalPosition } from "../types.js";
import { formatYouTubeDashboard, formatActivity, nextSteps } from "../formatters.js";
import { buildCostBasisMap, detectFeeRecipients } from "./depositors.js";

export function register(server: McpServer): void {
  server.tool(
    "get_youtube_dashboard",
    `Get a comprehensive, presentation-ready dashboard for the Finanzgoblin Enzyme vault.

Single-call tool that composes multiple data sources into a YouTube-showcase-ready summary:
- Headline stats: AUM, share price, total shares, tracked assets
- Depositor health: total depositors, active holders, profit ratio
- Top 5 holdings with USD values
- Recent activity (last 5 events)
- AI-generated talking points for video content

This is the "give me everything at a glance" tool. For deeper analysis,
follow the Next Steps to drill into specific areas.

Note: this makes multiple parallel RPC calls and may take 10-20 seconds.`,
    {},
    async () => {
      try {
        const currentBlock = await fetchCurrentBlock();
        const recentFromBlock = Math.max(
          VAULT_CREATION_BLOCK,
          currentBlock - 30 * BLOCKS_PER_DAY
        );

        // Phase 1: Parallel fetch everything
        const [state, denomInfo, assets, allTransfers, recentTransfers, sharesBought, extPositions] =
          await Promise.all([
            fetchVaultState(),
            fetchDenominationAssetInfo(),
            fetchAllTrackedAssets(),
            fetchShareTransfers(),
            fetchShareTransfers(recentFromBlock),
            fetchSharesBoughtEvents(),
            fetchExternalPositions(),
          ]);

        // Phase 2: Prices
        const assetAddresses = assets.map((a) => a.address);
        const prices = await fetchTokenPrices(assetAddresses);

        for (const asset of assets) {
          const price = prices.get(asset.address.toLowerCase());
          if (price != null) {
            asset.priceUsd = price;
            asset.valueUsd = bigintToFloat(asset.balance, asset.decimals) * price;
          }
        }

        // Merge tracked assets and external position assets into unified top holdings
        const allHoldings: TrackedAsset[] = [
          ...assets,
          // Convert external position assets into TrackedAsset shape for unified ranking
          ...extPositions.flatMap((pos) =>
            pos.managedAssets
              .filter((a) => a.amount > 0n)
              .map((a) => ({
                address: a.address,
                name: `${a.name} (${pos.typeName})`,
                symbol: a.symbol,
                decimals: a.decimals,
                balance: a.amount,
                priceUsd: a.priceUsd,
                valueUsd: a.valueUsd,
              }))
          ),
        ];

        // Sort by value for top holdings
        const topHoldings = allHoldings
          .filter((a) => a.valueUsd != null && a.valueUsd > 0)
          .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0))
          .slice(0, 5);

        // Depositor health: discover all addresses from Transfer events
        const depositorAddrs = new Set<string>();
        for (const t of allTransfers) {
          if (t.from !== ZERO_ADDRESS) depositorAddrs.add(t.from.toLowerCase());
          if (t.to !== ZERO_ADDRESS) depositorAddrs.add(t.to.toLowerCase());
        }

        const currentSharePrice = bigintToFloat(state.grossShareValue, denomInfo.decimals);

        // Check balances
        const balanceResults = await Promise.allSettled(
          [...depositorAddrs].map(async (addr) => {
            const bal = await fetchShareBalance(addr);
            return { addr, bal };
          })
        );

        let activeCount = 0;
        let inProfitCount = 0;

        // Build invested-amount lookup from SharesBought events (buyer-based)
        const investedByAddr = new Map<string, bigint>();
        const sharesBoughtByAddr = new Map<string, bigint>();
        for (const sb of sharesBought) {
          const addr = sb.buyer.toLowerCase();
          investedByAddr.set(addr, (investedByAddr.get(addr) ?? 0n) + sb.investmentAmount);
          sharesBoughtByAddr.set(addr, (sharesBoughtByAddr.get(addr) ?? 0n) + sb.sharesReceived);
        }

        // Detect fee recipients and build cost basis map
        const feeRecipients = detectFeeRecipients(sharesBought, allTransfers);
        const costBasisMap = buildCostBasisMap(
          investedByAddr, sharesBoughtByAddr, allTransfers,
          currentSharePrice, currentBlock, denomInfo.decimals,
          feeRecipients,
        );

        for (const r of balanceResults) {
          if (r.status !== "fulfilled") continue;
          const { addr, bal } = r.value;
          if (bal > 0n) {
            activeCount++;
            const costBasis = costBasisMap.get(addr);
            if (costBasis) {
              if (costBasis.method === "fee_recipient") {
                inProfitCount++; // pure fee shares are pure profit
              } else if (costBasis.isFeeRecipient) {
                inProfitCount++; // hybrid: fee earnings supplement invested capital
              } else if (costBasis.method !== "unknown" && costBasis.estimatedInvested > 0n) {
                const investedFloat = bigintToFloat(costBasis.estimatedInvested, denomInfo.decimals);
                const currentValue = bigintToFloat(bal, 18) * currentSharePrice;
                if (currentValue > investedFloat) {
                  inProfitCount++;
                }
              }
            }
          }
        }

        // Recent activity from Transfer events
        const recentActivity: VaultActivity[] = [];
        for (const t of recentTransfers) {
          let type: "deposit" | "redemption" | "transfer";
          if (t.type === "mint") type = "deposit";
          else if (t.type === "burn") type = "redemption";
          else type = "transfer";

          const activity: VaultActivity = {
            type,
            txHash: t.txHash,
            blockNumber: t.blockNumber,
            timestamp: null,
            from: t.from,
            to: t.to,
          };
          if (type === "deposit") activity.sharesReceived = t.shares;
          else if (type === "redemption") activity.sharesRedeemed = t.shares;
          else activity.sharesTransferred = t.shares;

          recentActivity.push(activity);
        }
        recentActivity.sort((a, b) => b.blockNumber - a.blockNumber);

        // Fetch timestamps for recent activity
        const toFetchTs = recentActivity.slice(0, 5);
        const timestamps = await Promise.allSettled(
          toFetchTs.map((a) => fetchBlockTimestamp(a.blockNumber))
        );
        for (let i = 0; i < toFetchTs.length; i++) {
          if (timestamps[i].status === "fulfilled") {
            toFetchTs[i].timestamp = (timestamps[i] as PromiseFulfilledResult<number | null>).value;
          }
        }

        const totalMints = allTransfers.filter((t) => t.type === "mint").length;
        const totalBurns = allTransfers.filter((t) => t.type === "burn").length;

        const depositorHealth = {
          total: depositorAddrs.size,
          active: activeCount,
          inProfit: inProfitCount,
          profitRatio: activeCount > 0 ? inProfitCount / activeCount : 0,
        };

        // Talking points
        const talkingPoints = generateTalkingPoints(
          state,
          denomInfo,
          topHoldings,
          depositorHealth,
          recentActivity,
          totalMints,
          totalBurns,
          extPositions
        );

        const text = [
          formatYouTubeDashboard(
            state,
            denomInfo,
            topHoldings,
            depositorHealth,
            recentActivity,
            talkingPoints,
            extPositions
          ),
          "",
          nextSteps("get_youtube_dashboard"),
        ].join("\n");

        return { content: [{ type: "text" as const, text }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error generating dashboard: ${msg}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}

function generateTalkingPoints(
  state: { trackedAssetCount: number; totalSupply: bigint; gav: bigint },
  denomInfo: { symbol: string; decimals: number; priceUsd: number | null },
  topHoldings: TrackedAsset[],
  depositorHealth: { total: number; active: number; inProfit: number; profitRatio: number },
  recentActivity: VaultActivity[],
  totalDeposits: number,
  totalRedemptions: number,
  extPositions: ExternalPosition[] = []
): string[] {
  const points: string[] = [];

  // Portfolio composition
  if (topHoldings.length > 0 && topHoldings[0].valueUsd != null) {
    const totalValue = topHoldings.reduce((s, h) => s + (h.valueUsd ?? 0), 0);
    const topPct = totalValue > 0 ? ((topHoldings[0].valueUsd ?? 0) / totalValue * 100) : 0;
    if (topPct > 40) {
      points.push(
        `Top holding ${topHoldings[0].symbol} makes up ${topPct.toFixed(0)}% of the portfolio — concentrated bet or core position?`
      );
    }
  }

  // Activity patterns
  const recentDeposits = recentActivity.filter((a) => a.type === "deposit");
  const recentRedemptions = recentActivity.filter((a) => a.type === "redemption");
  if (recentDeposits.length > recentRedemptions.length && recentDeposits.length >= 2) {
    points.push("More deposits than redemptions recently — growing interest in the vault");
  } else if (recentRedemptions.length > recentDeposits.length && recentRedemptions.length >= 2) {
    points.push("More redemptions than deposits recently — could discuss what's driving exits");
  }

  // Diversification
  if (state.trackedAssetCount > 10) {
    points.push(
      `Holding ${state.trackedAssetCount} different assets — diversified approach across DeFi`
    );
  } else if (state.trackedAssetCount <= 3) {
    points.push(
      `Concentrated portfolio with just ${state.trackedAssetCount} assets — focused conviction strategy`
    );
  }

  // External positions
  const convexPos = extPositions.find((p) => p.typeName.includes("Convex"));
  if (convexPos && convexPos.totalValueUsd > 0) {
    const gavUsd = denomInfo.priceUsd != null
      ? bigintToFloat(state.gav, denomInfo.decimals) * denomInfo.priceUsd
      : null;
    const extPct = gavUsd && gavUsd > 0
      ? ((convexPos.totalValueUsd / gavUsd) * 100).toFixed(0)
      : "?";
    const cvxAsset = convexPos.managedAssets[0];
    const cvxAmount = cvxAsset
      ? bigintToFloat(cvxAsset.amount, cvxAsset.decimals).toLocaleString("en-US", { maximumFractionDigits: 0 })
      : "?";
    points.push(
      `vlCVX position: ${cvxAmount} CVX locked (~${extPct}% of AUM) — earning bribe revenue via Curve governance`
    );
  }

  // Overall lifetime stats
  if (totalDeposits > 0) {
    points.push(
      `Lifetime: ${totalDeposits} deposits, ${totalRedemptions} redemptions across ${depositorHealth.total} unique addresses`
    );
  }

  return points;
}
