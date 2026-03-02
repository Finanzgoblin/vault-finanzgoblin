import type {
  VaultState,
  TrackedAsset,
  DenominationAssetInfo,
  PortfolioSnapshot,
  Depositor,
  DepositorPnL,
  CostBasisInfo,
  ProfitAnalysisSummary,
  VaultActivity,
  ExternalPosition,
} from "./types.js";
import { bigintToFloat } from "./api.js";

// ── Primitive Formatters ────────────────────────────────────────────────────

export function formatUsd(val: number): string {
  if (Math.abs(val) >= 1_000_000) return `$${(val / 1_000_000).toFixed(2)}M`;
  if (Math.abs(val) >= 1_000) return `$${(val / 1_000).toFixed(2)}K`;
  return `$${val.toFixed(2)}`;
}

export function formatPct(val: number): string {
  return `${val >= 0 ? "+" : ""}${val.toFixed(2)}%`;
}

export function formatTokenAmount(val: number, symbol: string): string {
  if (Math.abs(val) >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M ${symbol}`;
  if (Math.abs(val) >= 1) return `${val.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${symbol}`;
  return `${val.toFixed(6)} ${symbol}`;
}

export function formatDate(timestamp: number): string {
  return new Date(timestamp * 1000).toISOString().split("T")[0];
}

export function formatAddress(addr: string): string {
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`;
}

export function daysSince(timestamp: number): number {
  return Math.floor((Date.now() / 1000 - timestamp) / 86400);
}

// ── Vault State Formatter ───────────────────────────────────────────────────

export function formatVaultDetails(
  state: VaultState,
  denomInfo: DenominationAssetInfo,
  denomDecimals: number
): string {
  const gav = bigintToFloat(state.gav, denomDecimals);
  const sharePrice = bigintToFloat(state.grossShareValue, denomDecimals);
  const totalShares = bigintToFloat(state.totalSupply, 18);
  const gavUsd = denomInfo.priceUsd != null ? gav * denomInfo.priceUsd : null;

  const lines: string[] = [
    `=== ${state.name} (${state.symbol}) ===`,
    ``,
    `Vault: ${state.name}`,
    `Owner: ${state.owner}`,
    `Denomination Asset: ${denomInfo.symbol} (${denomInfo.address})`,
    ``,
    `--- Live On-Chain State ---`,
    `GAV: ${formatTokenAmount(gav, denomInfo.symbol)}${gavUsd != null ? ` (${formatUsd(gavUsd)})` : ""}`,
    `Share Price: ${sharePrice.toFixed(6)} ${denomInfo.symbol}${denomInfo.priceUsd != null ? ` (${formatUsd(sharePrice * denomInfo.priceUsd)})` : ""}`,
    `Total Shares: ${totalShares.toFixed(4)}`,
    `Tracked Assets: ${state.trackedAssetCount}`,
  ];

  return lines.join("\n");
}

// ── Portfolio Formatter ─────────────────────────────────────────────────────

export function formatPortfolio(snapshot: PortfolioSnapshot): string {
  const lines: string[] = [
    `=== Portfolio Snapshot ===`,
    `Total Value: ${formatUsd(snapshot.totalValueUsd)}`,
    `GAV (denomination): ${snapshot.gavDenominated.toFixed(4)}`,
    `Assets: ${snapshot.assets.length}`,
    ``,
  ];

  // Sort by value descending
  const sorted = [...snapshot.assets]
    .filter((a) => a.valueUsd != null && a.valueUsd > 0)
    .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));

  for (const asset of sorted) {
    const pct = snapshot.totalValueUsd > 0 && asset.valueUsd != null
      ? ((asset.valueUsd / snapshot.totalValueUsd) * 100).toFixed(1)
      : "?";
    const balStr = bigintToFloat(asset.balance, asset.decimals).toFixed(4);
    lines.push(
      `  ${asset.symbol.padEnd(10)} ${balStr.padStart(14)} | ${asset.valueUsd != null ? formatUsd(asset.valueUsd).padStart(10) : "no price".padStart(10)} | ${pct}%`
    );
  }

  if (snapshot.unpricedAssets.length > 0) {
    lines.push(``);
    lines.push(`Unpriced assets (${snapshot.unpricedAssets.length}): ${snapshot.unpricedAssets.map(formatAddress).join(", ")}`);
  }

  return lines.join("\n");
}

export function formatPortfolioHints(snapshot: PortfolioSnapshot): string[] {
  const hints: string[] = [];
  const sorted = [...snapshot.assets]
    .filter((a) => a.valueUsd != null && a.valueUsd > 0)
    .sort((a, b) => (b.valueUsd ?? 0) - (a.valueUsd ?? 0));

  // Concentration warning
  if (sorted.length > 0 && snapshot.totalValueUsd > 0) {
    const topPct = ((sorted[0].valueUsd ?? 0) / snapshot.totalValueUsd) * 100;
    if (topPct > 50) {
      hints.push(
        `Concentration: ${sorted[0].symbol} represents ${topPct.toFixed(1)}% of portfolio. ` +
        `This could indicate: (A) high-conviction position, (B) illiquid asset that hasn't been rebalanced, ` +
        `(C) denomination asset reserve for future deployments.`
      );
    }
  }

  // Unpriced assets
  if (snapshot.unpricedAssets.length > 0) {
    hints.push(
      `${snapshot.unpricedAssets.length} asset(s) could not be priced via DefiLlama. ` +
      `These may be LP tokens, protocol-specific tokens, or newly deployed contracts. ` +
      `Actual portfolio value could be higher than reported.`
    );
  }

  // Dust detection
  const dustCount = sorted.filter(
    (a) => a.valueUsd != null && a.valueUsd < 1 && a.valueUsd > 0
  ).length;
  if (dustCount > 3) {
    hints.push(
      `${dustCount} assets have <$1 value (dust positions). ` +
      `This could indicate: (A) residual amounts from trades, (B) airdropped tokens, ` +
      `(C) tokens that lost most of their value.`
    );
  }

  return hints;
}

// ── Depositor Formatter ─────────────────────────────────────────────────────

export function formatDepositorList(depositors: Depositor[], denomSymbol: string): string {
  const lines: string[] = [
    `=== Vault Depositors (${depositors.length}) ===`,
    ``,
  ];

  const sorted = [...depositors].sort((a, b) => b.currentValueDenominated - a.currentValueDenominated);

  for (const dep of sorted) {
    const shares = bigintToFloat(dep.currentShares, 18);
    lines.push(
      `  ${formatAddress(dep.address)} | ${shares.toFixed(4)} shares | ` +
      `${dep.currentValueDenominated.toFixed(4)} ${denomSymbol} | ` +
      `${dep.ownershipPct.toFixed(2)}% ownership`
    );
  }

  return lines.join("\n");
}

export function formatDepositorHints(depositors: Depositor[]): string[] {
  const hints: string[] = [];
  const active = depositors.filter((d) => d.currentShares > 0n);

  if (active.length === 0) {
    hints.push("No active depositors found. The vault may have no external investors.");
    return hints;
  }

  // Whale concentration
  const totalShares = active.reduce((sum, d) => sum + d.currentShares, 0n);
  if (totalShares > 0n && active.length > 1) {
    const topDepositor = active.reduce((a, b) => (a.currentShares > b.currentShares ? a : b));
    const topPct = Number((topDepositor.currentShares * 10000n) / totalShares) / 100;
    if (topPct > 50) {
      hints.push(
        `Whale concentration: ${formatAddress(topDepositor.address)} holds ${topPct.toFixed(1)}% of all shares. ` +
        `A redemption from this address would significantly impact the vault.`
      );
    }
  }

  return hints;
}

// ── Profit Analysis Formatter ───────────────────────────────────────────────

export function formatCostBasisLabel(info: CostBasisInfo): string {
  switch (info.method) {
    case "direct":
      return "direct";
    case "inherited":
      return info.sourceAddress
        ? `inherited from ${formatAddress(info.sourceAddress)}`
        : "inherited";
    case "transfer_price":
      return "estimated (transfer-time price)";
    case "fee_recipient":
      return "fee recipient";
    case "unknown":
      return "unknown";
  }
}

export function formatProfitAnalysis(summary: ProfitAnalysisSummary, denomSymbol: string, denomDecimals: number = 6): string {
  const bd = summary.costBasisBreakdown;
  const lines: string[] = [
    `=== Depositor Profit Analysis ===`,
    ``,
    `Overview:`,
    `  Total depositors (ever): ${summary.totalDepositors}`,
    `  Active (still holding): ${summary.activeDepositors}`,
    `  In profit: ${summary.inProfitCount} (${summary.activeDepositors > 0 ? ((summary.inProfitCount / summary.activeDepositors) * 100).toFixed(1) : 0}%)`,
    `  At loss: ${summary.atLossCount}`,
    ``,
    `Cost Basis Coverage:`,
    `  Direct (on-chain): ${bd.direct}`,
    `  Inherited (from direct depositor): ${bd.inherited}`,
    `  Transfer-price (estimated): ${bd.transfer_price}`,
    `  Fee recipient: ${bd.fee_recipient}${(() => {
      const hybridCount = summary.depositorPnLs.filter(p =>
        p.currentShares > 0n && p.costBasis.isFeeRecipient && p.costBasis.method !== "fee_recipient"
      ).length;
      return hybridCount > 0 ? ` (+ ${hybridCount} hybrid investor/fee recipient)` : "";
    })()}`,
    `  Unknown: ${bd.unknown}`,
    ``,
    `Return Distribution:`,
    `  Mean: ${formatPct(summary.meanReturnPct)}`,
    `  Median: ${formatPct(summary.medianReturnPct)}`,
    `  Best: ${formatPct(summary.bestReturnPct)}`,
    `  Worst: ${formatPct(summary.worstReturnPct)}`,
    `  Q25: ${formatPct(summary.quartiles.q25)} | Q50: ${formatPct(summary.quartiles.q50)} | Q75: ${formatPct(summary.quartiles.q75)}`,
    ``,
    `--- Per-Depositor Breakdown ---`,
    ``,
    `Three P&L framings are presented for each depositor (see protocol context for explanation):`,
    `  (A) Simple P&L: current value vs total deposited — fast check, ignores partial redemptions`,
    `  (B) Share-price P&L: weighted avg entry price vs current — accounts for DCA/multiple deposits`,
    `  (C) Comprehensive P&L: unrealized + realized gains — most complete, but estimates redemption value`,
    ``,
  ];

  // Dust threshold: 0.001 shares (1e15 wei) — filters out rounding remnants from transfers
  const DUST_THRESHOLD = 10n ** 15n;
  const sorted = [...summary.depositorPnLs]
    .filter((d) => d.currentShares > DUST_THRESHOLD)
    .sort((a, b) => b.comprehensivePnlPct - a.comprehensivePnlPct);

  for (const pnl of sorted) {
    const sharesFloat = bigintToFloat(pnl.currentShares, 18);
    const sharesStr = sharesFloat < 1 ? sharesFloat.toFixed(4) : sharesFloat.toFixed(2);
    const basisLabel = formatCostBasisLabel(pnl.costBasis);
    const isHybrid = pnl.costBasis.isFeeRecipient && pnl.costBasis.method !== "fee_recipient";

    if (pnl.costBasis.method === "fee_recipient") {
      // Pure fee recipient — no capital invested
      lines.push(`  ${formatAddress(pnl.address)} [FEE RECIPIENT] — ${sharesStr} shares`);
      lines.push(`    Fee shares earned: ${pnl.currentValueDenominated.toFixed(2)} ${denomSymbol}`);
      lines.push(`    No capital invested — shares from management/performance fee settlements`);
      lines.push(``);
    } else if (isHybrid) {
      // Hybrid: fee recipient + investor
      const feeShares = pnl.costBasis.feeSharesMinted ?? 0n;
      const feeSharesFloat = bigintToFloat(feeShares, 18);
      const feeValue = feeSharesFloat * pnl.currentSharePrice;
      const status = pnl.inProfit ? "PROFIT" : "LOSS";
      lines.push(`  ${formatAddress(pnl.address)} [${status}] (${basisLabel} + fee recipient) — ${sharesStr} shares`);
      lines.push(`    Capital invested (${basisLabel}): ${bigintToFloat(pnl.totalInvested, denomDecimals).toFixed(2)} ${denomSymbol}`);
      lines.push(`    Fee shares earned: ${feeSharesFloat < 1 ? feeSharesFloat.toFixed(4) : feeSharesFloat.toFixed(2)} shares (${feeValue.toFixed(2)} ${denomSymbol})`);
      lines.push(`    Total current value: ${pnl.currentValueDenominated.toFixed(2)} ${denomSymbol}`);
      lines.push(`    (A) Net P&L (incl. fees): ${formatPct(pnl.simplePnlPct)}`);
      lines.push(`    (B) Share-price P&L (capital only): entry ${pnl.weightedAvgEntryPrice.toFixed(6)} → current ${pnl.currentSharePrice.toFixed(6)} = ${formatPct(pnl.sharePricePnlPct)}`);
      lines.push(`    (C) Comprehensive P&L (incl. fees): ${formatPct(pnl.comprehensivePnlPct)}`);
      lines.push(``);
    } else {
      // Regular depositor
      const status = pnl.inProfit ? "PROFIT" : "LOSS";
      lines.push(`  ${formatAddress(pnl.address)} [${status}] (${basisLabel}) — ${sharesStr} shares`);
      lines.push(`    Invested: ${bigintToFloat(pnl.totalInvested, denomDecimals).toFixed(2)} ${denomSymbol}`);
      lines.push(`    Current value: ${pnl.currentValueDenominated.toFixed(2)} ${denomSymbol}`);
      lines.push(`    (A) Simple P&L: ${formatPct(pnl.simplePnlPct)}`);
      lines.push(`    (B) Share-price P&L: entry ${pnl.weightedAvgEntryPrice.toFixed(6)} → current ${pnl.currentSharePrice.toFixed(6)} = ${formatPct(pnl.sharePricePnlPct)}`);
      lines.push(`    (C) Comprehensive P&L: ${formatPct(pnl.comprehensivePnlPct)}`);
      lines.push(``);
    }
  }

  return lines.join("\n");
}

export function formatProfitHints(summary: ProfitAnalysisSummary): string[] {
  const hints: string[] = [];

  if (summary.activeDepositors === 0) {
    hints.push("No active depositors to analyze.");
    return hints;
  }

  const profitRatio = summary.inProfitCount / summary.activeDepositors;
  if (profitRatio >= 0.8) {
    hints.push(
      `Strong depositor health: ${(profitRatio * 100).toFixed(0)}% of active depositors are in profit. ` +
      `This could indicate: (A) consistently good vault management, (B) recent share price increase benefiting all, ` +
      `(C) loss-making depositors already exited (survivorship bias).`
    );
  } else if (profitRatio <= 0.3) {
    hints.push(
      `Depositor stress: only ${(profitRatio * 100).toFixed(0)}% of active depositors are in profit. ` +
      `This could indicate: (A) recent drawdown, (B) many depositors entered near a local high, ` +
      `(C) fee drag exceeding returns for shorter-term holders.`
    );
  }

  // Entry price clustering
  const entryPrices = summary.depositorPnLs
    .filter((d) => d.currentShares > 0n)
    .map((d) => d.weightedAvgEntryPrice);

  if (entryPrices.length >= 3) {
    const mean = entryPrices.reduce((a, b) => a + b, 0) / entryPrices.length;
    const variance = entryPrices.reduce((sum, p) => sum + (p - mean) ** 2, 0) / entryPrices.length;
    const cv = Math.sqrt(variance) / mean;
    if (cv < 0.1) {
      hints.push(
        `Entry price clustering detected (CV=${(cv * 100).toFixed(1)}%). ` +
        `Most depositors entered at similar prices. If the share price approaches this cluster, ` +
        `expect either coordinated profit-taking or break-even exits.`
      );
    }
  }

  return hints;
}

// ── Activity Formatter ──────────────────────────────────────────────────────

export function formatActivity(activity: VaultActivity, denomSymbol: string): string {
  const ts = activity.timestamp != null ? formatDate(activity.timestamp) : `block ${activity.blockNumber}`;
  switch (activity.type) {
    case "deposit": {
      const amt = activity.investmentAmount != null
        ? bigintToFloat(activity.investmentAmount, 18).toFixed(4)
        : "?";
      const shares = activity.sharesReceived != null
        ? bigintToFloat(activity.sharesReceived, 18).toFixed(4)
        : "?";
      return `[${ts}] DEPOSIT: ${formatAddress(activity.to)} invested ${amt} ${denomSymbol} → ${shares} shares (tx: ${activity.txHash.slice(0, 10)}...)`;
    }
    case "redemption": {
      const shares = activity.sharesRedeemed != null
        ? bigintToFloat(activity.sharesRedeemed, 18).toFixed(4)
        : "?";
      return `[${ts}] REDEEM: ${formatAddress(activity.from)} redeemed ${shares} shares (tx: ${activity.txHash.slice(0, 10)}...)`;
    }
    case "transfer": {
      const shares = activity.sharesTransferred != null
        ? bigintToFloat(activity.sharesTransferred, 18).toFixed(4)
        : "?";
      return `[${ts}] TRANSFER: ${formatAddress(activity.from)} → ${formatAddress(activity.to)} ${shares} shares (tx: ${activity.txHash.slice(0, 10)}...)`;
    }
  }
}

export function formatActivityHints(activities: VaultActivity[]): string[] {
  const hints: string[] = [];

  const deposits = activities.filter((a) => a.type === "deposit");
  const redemptions = activities.filter((a) => a.type === "redemption");

  if (redemptions.length > deposits.length * 2 && redemptions.length >= 3) {
    hints.push(
      `Redemption-heavy period: ${redemptions.length} redemptions vs ${deposits.length} deposits. ` +
      `This could indicate: (A) profit-taking after a rally, (B) loss of confidence in vault strategy, ` +
      `(C) depositors rebalancing portfolios for external reasons. Cross-reference with get_vault_performance.`
    );
  }

  if (deposits.length > redemptions.length * 2 && deposits.length >= 3) {
    hints.push(
      `Deposit-heavy period: ${deposits.length} deposits vs ${redemptions.length} redemptions. ` +
      `This could indicate: (A) growing confidence, (B) response to a marketing push or content, ` +
      `(C) a single whale accumulating. Check get_vault_depositors for concentration.`
    );
  }

  return hints;
}

// ── YouTube Dashboard Formatter ─────────────────────────────────────────────

export function formatYouTubeDashboard(
  state: VaultState,
  denomInfo: DenominationAssetInfo,
  topHoldings: TrackedAsset[],
  depositorHealth: { total: number; active: number; inProfit: number; profitRatio: number },
  recentActivity: VaultActivity[],
  talkingPoints: string[],
  extPositions: ExternalPosition[] = []
): string {
  const denomDecimals = denomInfo.decimals;
  const gav = bigintToFloat(state.gav, denomDecimals);
  const sharePrice = bigintToFloat(state.grossShareValue, denomDecimals);
  const gavUsd = denomInfo.priceUsd != null ? gav * denomInfo.priceUsd : null;
  const sharePriceUsd = denomInfo.priceUsd != null ? sharePrice * denomInfo.priceUsd : null;

  const lines: string[] = [
    `╔══════════════════════════════════════════════════════════╗`,
    `║  ${state.name} (${state.symbol}) — YouTube Dashboard    ║`,
    `╚══════════════════════════════════════════════════════════╝`,
    ``,
    `📊 HEADLINE STATS`,
    `  AUM: ${formatTokenAmount(gav, denomInfo.symbol)}${gavUsd != null ? ` (${formatUsd(gavUsd)})` : ""}`,
    `  Share Price: ${sharePrice.toFixed(6)} ${denomInfo.symbol}${sharePriceUsd != null ? ` (${formatUsd(sharePriceUsd)})` : ""}`,
    `  Total Shares: ${bigintToFloat(state.totalSupply, 18).toFixed(4)}`,
    `  Tracked Assets: ${state.trackedAssetCount}`,
    `  External Positions: ${extPositions.length} (${extPositions.filter(p => p.managedAssets.length > 0).map(p => p.typeName).join(", ") || "none active"})`,
    ``,
    `👥 DEPOSITOR HEALTH`,
    `  Total depositors (ever): ${depositorHealth.total}`,
    `  Active holders: ${depositorHealth.active}`,
    `  In profit: ${depositorHealth.inProfit}/${depositorHealth.active} (${(depositorHealth.profitRatio * 100).toFixed(0)}%)`,
    ``,
    `💰 TOP HOLDINGS`,
  ];

  for (let i = 0; i < Math.min(5, topHoldings.length); i++) {
    const h = topHoldings[i];
    const val = h.valueUsd != null ? formatUsd(h.valueUsd) : "unpriced";
    lines.push(`  ${i + 1}. ${h.symbol} — ${val}`);
  }

  lines.push(``);
  lines.push(`📈 RECENT ACTIVITY`);
  const recent = recentActivity.slice(0, 5);
  if (recent.length === 0) {
    lines.push(`  No recent activity found.`);
  } else {
    for (const act of recent) {
      lines.push(`  ${formatActivity(act, denomInfo.symbol)}`);
    }
  }

  if (talkingPoints.length > 0) {
    lines.push(``);
    lines.push(`🎙️ TALKING POINTS`);
    for (const tp of talkingPoints) {
      lines.push(`  • ${tp}`);
    }
  }

  return lines.join("\n");
}

// ── Dissolution Conditions ──────────────────────────────────────────────────

export function dissolutionCondition(toolName: string): string {
  switch (toolName) {
    case "get_vault_details":
      return (
        "Dissolution condition: This snapshot is live on-chain state. " +
        "If calcGav() or calcGrossShareValue() reverts, the vault may be paused or in migration. " +
        "Share price validity depends on Enzyme's price oracle for tracked assets."
      );
    case "get_vault_portfolio":
      return (
        "Dissolution condition: Portfolio values depend on DefiLlama price availability. " +
        "Unpriced assets are NOT reflected in the total — actual portfolio value could be higher. " +
        "External positions (Aave, Compound, etc.) are not captured by getTrackedAssets() alone."
      );
    case "analyze_depositor_profit":
      return (
        "Dissolution condition: P&L accuracy depends on complete event history from block " +
        "15909000. If the vault emitted events before this block, analysis is partial. " +
        "Redemption value estimation assumes shares were worth the share price at redemption time, " +
        "which may diverge from actual received assets in redeemSharesForSpecificAssets calls."
      );
    case "get_vault_performance":
      return (
        "Dissolution condition: Performance uses subgraph data which may lag or have gaps. " +
        "If the denomination asset (e.g., WETH) moved significantly vs USD, the reported returns " +
        "reflect both vault alpha AND denomination asset price movement. These are not separated."
      );
    default:
      return "";
  }
}

// ── Next Steps Templates ────────────────────────────────────────────────────

export function nextSteps(toolName: string): string {
  const steps: Record<string, string[]> = {
    get_vault_details: [
      "get_vault_portfolio — full holdings breakdown with USD values",
      "get_vault_depositors — who's invested and how much",
      "get_youtube_dashboard — single-call showcase summary",
    ],
    get_vault_portfolio: [
      "get_external_positions — external DeFi positions (vlCVX, Aave, Uniswap V3)",
      "get_vault_activities — see recent trades that shaped this portfolio",
      "analyze_depositor_profit — are depositors making money?",
    ],
    get_vault_depositors: [
      "analyze_depositor_profit — full P&L for each depositor (three framings)",
      "get_vault_activities — deposit/redemption history",
      "get_vault_details — current vault state",
    ],
    analyze_depositor_profit: [
      "get_vault_performance — historical share price trends",
      "get_vault_activities — trace specific deposit/redemption events",
      "get_youtube_dashboard — showcase depositor health metrics",
    ],
    get_vault_activities: [
      "analyze_depositor_profit — P&L context for deposit/redemption patterns",
      "get_vault_portfolio — current state after these activities",
      "get_vault_depositors — current depositor list",
    ],
    get_vault_performance: [
      "analyze_depositor_profit — how performance translates to depositor returns",
      "get_vault_portfolio — current holdings driving performance",
      "get_vault_details — latest vault state",
    ],
    get_youtube_dashboard: [
      "get_vault_portfolio — drill into tracked ERC-20 holdings",
      "get_external_positions — external DeFi positions (vlCVX, Aave, etc.)",
      "analyze_depositor_profit — deep dive on depositor health",
    ],
  };

  const s = steps[toolName] ?? [];
  if (s.length === 0) return "";
  return "\n--- Next Steps ---\n" + s.map((line) => `• ${line}`).join("\n");
}
