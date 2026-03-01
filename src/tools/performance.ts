import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { VAULT_PROXY, VAULT_CREATION_BLOCK, BLOCKS_PER_DAY } from "../config.js";
import {
  fetchVaultState,
  fetchDenominationAssetInfo,
  fetchCurrentBlock,
  querySubgraph,
  bigintToFloat,
} from "../api.js";
import type { PerformanceAnalysis } from "../types.js";
import { formatPct, formatDate, dissolutionCondition, nextSteps } from "../formatters.js";

export function register(server: McpServer): void {
  server.tool(
    "get_vault_performance",
    `Get historical performance analysis for the Finanzgoblin Enzyme vault.

Combines current on-chain share price with historical data from the Enzyme subgraph
to compute returns, drawdowns, and trends.

Returns: share price at inception vs current, period returns, max drawdown depth
and duration, and data coverage statistics.

Important caveat: all values are in denomination asset terms. If the denomination
asset (e.g., WETH) moved significantly vs USD, the reported returns reflect BOTH
vault alpha AND denomination asset price movement. These are NOT separated — doing
so would require choosing a benchmark, which is an interpretive choice this tool
does not make for you.

The subgraph may have gaps in historical data. The coverage percentage tells you
how much of the vault's lifetime is represented. Interpret drawdown metrics with
caution when coverage is below 80%.

Use analyze_depositor_profit to see how historical performance translates to
individual depositor returns (which depend on entry timing).`,
    {},
    async () => {
      try {
        const [state, denomInfo] = await Promise.all([
          fetchVaultState(),
          fetchDenominationAssetInfo(),
        ]);

        const currentSharePrice = bigintToFloat(
          state.grossShareValue,
          denomInfo.decimals
        );

        // Try subgraph for historical data
        let analysis: PerformanceAnalysis;
        try {
          analysis = await fetchPerformanceFromSubgraph(
            currentSharePrice,
            denomInfo.decimals
          );
        } catch {
          // Fallback: minimal analysis with just current data
          analysis = {
            points: [],
            returnSinceInception: 0,
            maxDrawdownPct: 0,
            maxDrawdownFrom: null,
            maxDrawdownTo: null,
            currentSharePrice,
            inceptionSharePrice: 1.0, // default assumption
            coveragePct: 0,
          };
        }

        const lines: string[] = [
          `=== Vault Performance Analysis ===`,
          ``,
          `Current Share Price: ${currentSharePrice.toFixed(6)} ${denomInfo.symbol}`,
        ];

        if (analysis.inceptionSharePrice > 0 && analysis.coveragePct > 0) {
          lines.push(
            `Inception Share Price: ${analysis.inceptionSharePrice.toFixed(6)} ${denomInfo.symbol}`,
            `Return Since Inception: ${formatPct(analysis.returnSinceInception)}`,
            ``
          );
        }

        if (analysis.maxDrawdownPct < 0) {
          lines.push(
            `Max Drawdown: ${formatPct(analysis.maxDrawdownPct)}`,
            ...(analysis.maxDrawdownFrom != null
              ? [`  Peak: ${formatDate(analysis.maxDrawdownFrom)}`]
              : []),
            ...(analysis.maxDrawdownTo != null
              ? [`  Trough: ${formatDate(analysis.maxDrawdownTo)}`]
              : []),
            ``
          );
        } else {
          lines.push(`Max Drawdown: None detected (share price has not declined)`, ``);
        }

        lines.push(`Data Coverage: ${analysis.coveragePct.toFixed(1)}% of vault lifetime`);

        if (analysis.points.length > 0) {
          lines.push(`Historical data points: ${analysis.points.length}`);
        }

        if (analysis.coveragePct < 50) {
          lines.push(
            ``,
            `Warning: Low data coverage (${analysis.coveragePct.toFixed(1)}%). ` +
              `Historical metrics may not be representative. The Enzyme subgraph ` +
              `may not have indexed this vault's full history.`
          );
        }

        lines.push(
          "",
          dissolutionCondition("get_vault_performance"),
          nextSteps("get_vault_performance")
        );

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error fetching performance: ${msg}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}

// ── Subgraph Helper ─────────────────────────────────────────────────────────

async function fetchPerformanceFromSubgraph(
  currentSharePrice: number,
  denomDecimals: number
): Promise<PerformanceAnalysis> {
  const vaultId = VAULT_PROXY.toLowerCase();

  // Query fund entity for basic info
  const fundData = await querySubgraph<{
    fund: { id: string; name: string; inception: string } | null;
  }>(`{
    fund(id: "${vaultId}") {
      id
      name
      inception
    }
  }`);

  const inceptionTimestamp = fundData.fund?.inception
    ? parseInt(fundData.fund.inception)
    : Math.floor(Date.now() / 1000) - 365 * 86400;

  // Query historical share states if available
  // The enzyme-core subgraph may have different entity names depending on version
  // Try fetching portfolio states or share price history
  let points: Array<{ timestamp: number; sharePrice: number }> = [];

  try {
    const stateData = await querySubgraph<{
      fundStates: Array<{
        timestamp: string;
        shares: { totalSupply: string };
        portfolio: { holdings: Array<{ amount: string; asset: { price: { price: string } } }> };
      }>;
    }>(`{
      fundStates(
        where: { fund: "${vaultId}" }
        orderBy: timestamp
        orderDirection: asc
        first: 1000
      ) {
        timestamp
        shares { totalSupply }
        portfolio {
          holdings { amount asset { price { price } } }
        }
      }
    }`);

    if (stateData.fundStates) {
      for (const fs of stateData.fundStates) {
        const ts = parseInt(fs.timestamp);
        // Calculate GAV from holdings
        let gav = 0;
        if (fs.portfolio?.holdings) {
          for (const h of fs.portfolio.holdings) {
            const amount = parseFloat(h.amount || "0");
            const price = parseFloat(h.asset?.price?.price || "0");
            gav += amount * price;
          }
        }
        const supply = parseFloat(fs.shares?.totalSupply || "0");
        if (supply > 0 && gav > 0) {
          points.push({ timestamp: ts, sharePrice: gav / supply });
        }
      }
    }
  } catch {
    // Subgraph schema may differ — try alternative query
    try {
      const altData = await querySubgraph<{
        shareStates: Array<{ timestamp: string; sharePrice: string }>;
      }>(`{
        shareStates(
          where: { fund: "${vaultId}" }
          orderBy: timestamp
          first: 1000
        ) {
          timestamp
          sharePrice
        }
      }`);
      if (altData.shareStates) {
        points = altData.shareStates.map((s) => ({
          timestamp: parseInt(s.timestamp),
          sharePrice: parseFloat(s.sharePrice),
        }));
      }
    } catch {
      // Neither query worked — return minimal analysis
    }
  }

  // Add current point
  points.push({
    timestamp: Math.floor(Date.now() / 1000),
    sharePrice: currentSharePrice,
  });

  // Calculate metrics
  const inceptionPrice = points.length > 1 ? points[0].sharePrice : 1.0;
  const returnSinceInception =
    inceptionPrice > 0
      ? ((currentSharePrice / inceptionPrice) - 1) * 100
      : 0;

  // Max drawdown
  let peak = 0;
  let maxDd = 0;
  let ddFrom: number | null = null;
  let ddTo: number | null = null;
  let peakTs = 0;

  for (const p of points) {
    if (p.sharePrice > peak) {
      peak = p.sharePrice;
      peakTs = p.timestamp;
    }
    if (peak > 0) {
      const dd = ((p.sharePrice - peak) / peak) * 100;
      if (dd < maxDd) {
        maxDd = dd;
        ddFrom = peakTs;
        ddTo = p.timestamp;
      }
    }
  }

  // Coverage
  const now = Math.floor(Date.now() / 1000);
  const totalLifetime = now - inceptionTimestamp;
  const dataSpan =
    points.length > 1
      ? points[points.length - 1].timestamp - points[0].timestamp
      : 0;
  const coveragePct = totalLifetime > 0 ? (dataSpan / totalLifetime) * 100 : 0;

  return {
    points: points.map((p) => ({
      timestamp: p.timestamp,
      blockNumber: 0,
      grossShareValue: p.sharePrice,
      gav: 0,
      totalShares: 0,
    })),
    returnSinceInception,
    maxDrawdownPct: maxDd,
    maxDrawdownFrom: ddFrom,
    maxDrawdownTo: ddTo,
    currentSharePrice,
    inceptionSharePrice: inceptionPrice,
    coveragePct: Math.min(100, coveragePct),
  };
}
