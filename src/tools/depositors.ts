import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EVM_ADDRESS, ZERO_ADDRESS, VAULT_CREATION_BLOCK } from "../config.js";
import {
  fetchVaultState,
  fetchDenominationAssetInfo,
  fetchShareTransfers,
  fetchSharesBoughtEvents,
  fetchShareBalance,
  fetchCurrentBlock,
  bigintToFloat,
} from "../api.js";
import type {
  Depositor,
  DepositorPnL,
  ProfitAnalysisSummary,
  CostBasisInfo,
  CostBasisMethod,
  ShareTransfer,
  SharesBoughtEvent,
  DepositEvent,
  RedeemEvent,
} from "../types.js";
import {
  formatDepositorList,
  formatDepositorHints,
  formatProfitAnalysis,
  formatProfitHints,
  dissolutionCondition,
  nextSteps,
} from "../formatters.js";

// ── Fee Recipient Detection ──────────────────────────────────────────────────
// Fee recipients receive share mints during other depositors' transactions
// (management fee, performance fee, entrance fee settlements). They have no
// SharesBought events — their shares cost them nothing. All value is earned.
//
// Heuristic: an address that receives mints in >=3 txs that also contain
// SharesBought events, but never appears as a buyer in SharesBought itself.

export function detectFeeRecipients(
  sharesBought: SharesBoughtEvent[],
  transfers: ShareTransfer[],
): Set<string> {
  // Collect all SharesBought buyers and txHashes
  const buyers = new Set<string>();
  const txsWithDeposits = new Set<string>();
  for (const sb of sharesBought) {
    buyers.add(sb.buyer.toLowerCase());
    txsWithDeposits.add(sb.txHash.toLowerCase());
  }

  // Count how many deposit-txs each non-buyer address receives mints in
  const mintTxCount = new Map<string, number>();
  for (const t of transfers) {
    if (t.type !== "mint") continue;
    const recipient = t.to.toLowerCase();
    if (buyers.has(recipient)) continue; // real depositor, skip
    const tx = t.txHash.toLowerCase();
    if (!txsWithDeposits.has(tx)) continue; // not a deposit tx
    mintTxCount.set(recipient, (mintTxCount.get(recipient) ?? 0) + 1);
  }

  const feeRecipients = new Set<string>();
  for (const [addr, count] of mintTxCount) {
    if (count >= 3) feeRecipients.add(addr);
  }
  return feeRecipients;
}

// ── Cost Basis Classification (BFS through transfer graph) ──────────────────

export function buildCostBasisMap(
  investedByAddr: Map<string, bigint>,
  sharesBoughtByAddr: Map<string, bigint>,
  transfers: ShareTransfer[],
  currentSharePrice: number,
  currentBlock: number,
  denomDecimals: number,
  feeRecipients?: Set<string>,
): Map<string, CostBasisInfo> {
  const result = new Map<string, CostBasisInfo>();

  // Phase 1: Direct — addresses with SharesBought events
  for (const [addr, invested] of investedByAddr) {
    const sharesBought = sharesBoughtByAddr.get(addr) ?? 0n;
    result.set(addr, {
      method: "direct",
      confidence: "high",
      estimatedInvested: invested,
      sharesAccountedFor: sharesBought,
      limitations: "On-chain SharesBought events. Accurate if event scan covers full vault history.",
    });
  }

  // Phase 2: Build transfer graph (peer-to-peer only, sorted chronologically)
  const peerTransfers = transfers
    .filter((t) => t.type === "transfer")
    .sort((a, b) => a.blockNumber - b.blockNumber);

  // Group outgoing transfers by source address
  const outgoingByAddr = new Map<string, ShareTransfer[]>();
  for (const t of peerTransfers) {
    const from = t.from.toLowerCase();
    if (!outgoingByAddr.has(from)) outgoingByAddr.set(from, []);
    outgoingByAddr.get(from)!.push(t);
  }

  // Group incoming transfers by recipient
  const incomingByAddr = new Map<string, ShareTransfer[]>();
  for (const t of peerTransfers) {
    const to = t.to.toLowerCase();
    if (!incomingByAddr.has(to)) incomingByAddr.set(to, []);
    incomingByAddr.get(to)!.push(t);
  }

  // Phase 3: Inherited — BFS from direct depositors through outgoing transfers
  // Track avg entry price per address for propagation
  const avgEntryPrice = new Map<string, number>();
  for (const [addr, invested] of investedByAddr) {
    const shares = sharesBoughtByAddr.get(addr) ?? 0n;
    const sharesFloat = bigintToFloat(shares, 18);
    const investedFloat = bigintToFloat(invested, denomDecimals);
    if (sharesFloat > 0) {
      avgEntryPrice.set(addr, investedFloat / sharesFloat);
    }
  }

  const queue: Array<{ addr: string; hops: number }> = [];
  for (const addr of investedByAddr.keys()) {
    queue.push({ addr, hops: 0 });
  }

  const visited = new Set<string>(investedByAddr.keys());

  while (queue.length > 0) {
    const { addr: sourceAddr, hops } = queue.shift()!;
    const sourcePrice = avgEntryPrice.get(sourceAddr);
    if (sourcePrice == null || sourcePrice <= 0) continue;

    const outgoing = outgoingByAddr.get(sourceAddr) ?? [];
    for (const t of outgoing) {
      const recipient = t.to.toLowerCase();
      const existingMethod = result.get(recipient)?.method;
      if (existingMethod === "direct") continue; // never overwrite direct cost basis

      const sharesFloat = bigintToFloat(t.shares, 18);
      const inheritedCost = BigInt(
        Math.round(sharesFloat * sourcePrice * 10 ** denomDecimals)
      );

      const existing = result.get(recipient);
      if (existing && existing.method === "inherited") {
        // Accumulate from multiple sources
        existing.estimatedInvested += inheritedCost;
        existing.sharesAccountedFor += t.shares;
      } else if (!existing || existing.method !== "direct") {
        const hopCount = hops + 1;
        result.set(recipient, {
          method: "inherited",
          confidence: hopCount === 1 ? "medium" : "low",
          sourceAddress: sourceAddr,
          estimatedInvested: inheritedCost,
          sharesAccountedFor: t.shares,
          limitations: hopCount === 1
            ? `Inherited from ${sourceAddr.slice(0, 6)}...${sourceAddr.slice(-4)} avg entry price (${sourcePrice.toFixed(4)}). Actual transfer terms may differ.`
            : `${hopCount}-hop inheritance chain. Each hop compounds averaging error.`,
        });

        // Set avg entry price for this recipient so it can propagate further
        const totalShares = bigintToFloat(
          (existing?.sharesAccountedFor ?? 0n) + t.shares, 18
        );
        const totalCost = bigintToFloat(
          (existing?.estimatedInvested ?? 0n) + inheritedCost, denomDecimals
        );
        if (totalShares > 0) {
          avgEntryPrice.set(recipient, totalCost / totalShares);
        }
      }

      if (!visited.has(recipient)) {
        visited.add(recipient);
        queue.push({ addr: recipient, hops: hops + 1 });
      }
    }
  }

  // Phase 4: Transfer price — unclassified addresses with incoming transfers
  // Estimate cost via linear interpolation between inception (1.0) and current price
  const inceptionPrice = 1.0; // Enzyme default
  const blockRange = currentBlock - VAULT_CREATION_BLOCK;

  for (const [recipient, incoming] of incomingByAddr) {
    if (result.has(recipient)) continue; // already classified

    let totalCost = 0n;
    let totalShares = 0n;
    for (const t of incoming) {
      const progress = blockRange > 0
        ? Math.max(0, Math.min(1, (t.blockNumber - VAULT_CREATION_BLOCK) / blockRange))
        : 1;
      const estimatedPrice = inceptionPrice + (currentSharePrice - inceptionPrice) * progress;
      const sharesFloat = bigintToFloat(t.shares, 18);
      totalCost += BigInt(Math.round(sharesFloat * estimatedPrice * 10 ** denomDecimals));
      totalShares += t.shares;
    }

    result.set(recipient, {
      method: "transfer_price",
      confidence: "low",
      estimatedInvested: totalCost,
      sharesAccountedFor: totalShares,
      limitations: "Share price estimated via linear interpolation (inception 1.0 → current). Actual price trajectory may differ significantly.",
    });
  }

  // Phase 5: Fee recipient finalization
  // Tag fee recipients and compute their fee-minted shares. If a fee recipient was
  // already classified (e.g. "inherited" via BFS from a relay wallet), keep that
  // classification and add the fee flag. Otherwise, classify as pure "fee_recipient".
  if (feeRecipients) {
    // Sum all mints to each fee recipient (all mints are fee shares since they're not buyers)
    const feeMintsByAddr = new Map<string, bigint>();
    for (const t of transfers) {
      if (t.type !== "mint") continue;
      const to = t.to.toLowerCase();
      if (feeRecipients.has(to)) {
        feeMintsByAddr.set(to, (feeMintsByAddr.get(to) ?? 0n) + t.shares);
      }
    }

    for (const addr of feeRecipients) {
      const feeShares = feeMintsByAddr.get(addr) ?? 0n;
      const existing = result.get(addr);

      if (existing) {
        // Hybrid: already has cost basis from BFS or other phase — tag as fee recipient too
        existing.isFeeRecipient = true;
        existing.feeSharesMinted = feeShares;
      } else {
        // Pure fee recipient: no investment source found
        result.set(addr, {
          method: "fee_recipient",
          confidence: "high",
          estimatedInvested: 0n,
          sharesAccountedFor: 0n,
          isFeeRecipient: true,
          feeSharesMinted: feeShares,
          limitations: "Fee recipient — shares minted from management/performance/entrance fee settlements. No capital invested.",
        });
      }
    }
  }

  // Phase 6: Unknown — addresses with only mints (fee shares) or only burns, no transfers
  // These are handled by the caller — any address not in result gets "unknown"

  return result;
}

export function register(server: McpServer): void {
  // ── Tool 1: get_vault_depositors ────────────────────────────────────────

  server.tool(
    "get_vault_depositors",
    `Get all depositors of the Finanzgoblin Enzyme vault with their current positions.

Scans on-chain SharesBought and SharesRedeemed events to discover all addresses that
ever interacted with the vault, then reads their current share balance via balanceOf().

Returns: per-depositor address, shares held, value in denomination asset, ownership %,
and first deposit block.

Note: this scans from vault creation (block ~15909000) to present. For a vault with
many events, this may take 10-30 seconds due to eth_getLogs pagination.

Addresses that received shares via ERC-20 Transfer (not through deposit) may not appear
in the event scan. The analysis is "deposit-event complete, not transfer-complete."

Use analyze_depositor_profit for full P&L breakdown per depositor.`,
    {},
    async () => {
      try {
        const [state, denomInfo, transfers] = await Promise.all([
          fetchVaultState(),
          fetchDenominationAssetInfo(),
          fetchShareTransfers(),
        ]);

        const sharePrice = bigintToFloat(state.grossShareValue, denomInfo.decimals);
        const denomPriceUsd = denomInfo.priceUsd;

        // Discover all unique addresses from Transfer events
        const addressSet = new Set<string>();
        const firstSeenBlock = new Map<string, number>();
        for (const t of transfers) {
          for (const addr of [t.from, t.to]) {
            if (addr === ZERO_ADDRESS) continue;
            const lower = addr.toLowerCase();
            addressSet.add(lower);
            const existing = firstSeenBlock.get(lower);
            if (existing == null || t.blockNumber < existing) {
              firstSeenBlock.set(lower, t.blockNumber);
            }
          }
        }

        // Fetch current balances
        const depositors: Depositor[] = [];
        const balanceResults = await Promise.allSettled(
          [...addressSet].map(async (addr) => {
            const balance = await fetchShareBalance(addr);
            return { addr, balance };
          })
        );

        const totalShares = state.totalSupply;

        for (const result of balanceResults) {
          if (result.status !== "fulfilled") continue;
          const { addr, balance } = result.value;

          const valueDenom = bigintToFloat(balance, 18) * sharePrice;
          const valueUsd = denomPriceUsd != null ? valueDenom * denomPriceUsd : null;
          const ownershipPct =
            totalShares > 0n
              ? Number((balance * 10000n) / totalShares) / 100
              : 0;

          depositors.push({
            address: addr,
            currentShares: balance,
            currentValueDenominated: valueDenom,
            currentValueUsd: valueUsd,
            ownershipPct,
            firstDepositBlock: firstSeenBlock.get(addr) ?? 0,
            firstDepositTimestamp: null,
          });
        }

        // Sort by value descending
        depositors.sort((a, b) => b.currentValueDenominated - a.currentValueDenominated);

        const active = depositors.filter((d) => d.currentShares > 0n);
        const hints = formatDepositorHints(depositors);

        const text = [
          formatDepositorList(active, denomInfo.symbol),
          "",
          `Total unique addresses: ${depositors.length}`,
          `Active holders (shares > 0): ${active.length}`,
          `Exited (shares = 0): ${depositors.length - active.length}`,
          "",
          ...(hints.length > 0
            ? ["--- Observations ---", ...hints.map((h) => `• ${h}`), ""]
            : []),
          nextSteps("get_vault_depositors"),
        ].join("\n");

        return { content: [{ type: "text" as const, text }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            { type: "text" as const, text: `Error fetching depositors: ${msg}` },
          ],
          isError: true,
        };
      }
    }
  );

  // ── Tool 2: analyze_depositor_profit ──────────────────────────────────

  server.tool(
    "analyze_depositor_profit",
    `Analyze profit/loss for every depositor of the Finanzgoblin Enzyme vault.

This is the key "are my users in profit?" tool. It reconstructs each depositor's
investment history from on-chain events and computes P&L using three competing framings:

(A) Simple P&L: current value vs total deposited — fast check, ignores redemptions already taken
(B) Share-price P&L: weighted-average entry price vs current share price — accounts for DCA
(C) Comprehensive P&L: unrealized + estimated realized gains — most complete picture

The three framings can disagree. This is intentional (generative friction). A depositor
who already redeemed half their shares at a profit will look "at a loss" under framing (A)
but "in profit" under framings (B) and (C). Neither framing is wrong — each reveals something
the others hide. See get_protocol_context(topic="depositor_analysis") for details.

Returns: per-depositor breakdown + aggregate stats (count in profit, median return, quartiles).

Optionally filter to a single depositor address for focused analysis.`,
    {
      depositor_address: EVM_ADDRESS.optional().describe(
        "Filter to a single depositor address. Omit to analyze all."
      ),
    },
    async ({ depositor_address }) => {
      try {
        const [state, denomInfo, transfers, sharesBought, currentBlock] = await Promise.all([
          fetchVaultState(),
          fetchDenominationAssetInfo(),
          fetchShareTransfers(),
          fetchSharesBoughtEvents(),
          fetchCurrentBlock(),
        ]);

        const currentSharePrice = bigintToFloat(
          state.grossShareValue,
          denomInfo.decimals
        );

        // Build invested-amount lookup from SharesBought events (buyer-based)
        const investedByAddr = new Map<string, bigint>();
        const sharesBoughtByAddr = new Map<string, bigint>();
        for (const sb of sharesBought) {
          const addr = sb.buyer.toLowerCase();
          investedByAddr.set(addr, (investedByAddr.get(addr) ?? 0n) + sb.investmentAmount);
          sharesBoughtByAddr.set(addr, (sharesBoughtByAddr.get(addr) ?? 0n) + sb.sharesReceived);
        }

        // Detect fee recipients and build cost basis map
        const feeRecipients = detectFeeRecipients(sharesBought, transfers);
        const costBasisMap = buildCostBasisMap(
          investedByAddr, sharesBoughtByAddr, transfers,
          currentSharePrice, currentBlock, denomInfo.decimals,
          feeRecipients,
        );

        // Group transfers by address: mints = deposits, burns = redemptions
        const mintsByAddr = new Map<string, ShareTransfer[]>();
        const burnsByAddr = new Map<string, ShareTransfer[]>();

        for (const t of transfers) {
          if (t.type === "mint") {
            const addr = t.to.toLowerCase();
            if (!mintsByAddr.has(addr)) mintsByAddr.set(addr, []);
            mintsByAddr.get(addr)!.push(t);
          } else if (t.type === "burn") {
            const addr = t.from.toLowerCase();
            if (!burnsByAddr.has(addr)) burnsByAddr.set(addr, []);
            burnsByAddr.get(addr)!.push(t);
          }
        }

        // Get all unique addresses from Transfer events
        const allAddresses = new Set<string>();
        for (const t of transfers) {
          if (t.from !== ZERO_ADDRESS) allAddresses.add(t.from.toLowerCase());
          if (t.to !== ZERO_ADDRESS) allAddresses.add(t.to.toLowerCase());
        }

        let addresses = [...allAddresses];
        if (depositor_address) {
          addresses = addresses.filter(
            (a) => a === depositor_address.toLowerCase()
          );
        }

        // Fetch current balances
        const balances = new Map<string, bigint>();
        const balanceResults = await Promise.allSettled(
          addresses.map(async (addr) => {
            const bal = await fetchShareBalance(addr);
            return { addr, bal };
          })
        );
        for (const r of balanceResults) {
          if (r.status === "fulfilled") balances.set(r.value.addr, r.value.bal);
        }

        // Compute P&L per depositor using cost basis classification
        const pnls: DepositorPnL[] = [];

        for (const addr of addresses) {
          const mints = mintsByAddr.get(addr) ?? [];
          const burns = burnsByAddr.get(addr) ?? [];
          const currentShares = balances.get(addr) ?? 0n;

          const totalSharesMinted = mints.reduce((sum, m) => sum + m.shares, 0n);
          const totalSharesBurned = burns.reduce((sum, b) => sum + b.shares, 0n);
          const totalSharesBurnedFloat = bigintToFloat(totalSharesBurned, 18);

          // Get cost basis from classification map
          const costBasis: CostBasisInfo = costBasisMap.get(addr) ?? {
            method: "unknown" as CostBasisMethod,
            confidence: "low" as const,
            estimatedInvested: 0n,
            sharesAccountedFor: 0n,
            limitations: "No SharesBought events and no traceable transfer source. May be fee shares or pre-scan transfers.",
          };

          const totalInvested = costBasis.estimatedInvested;
          const investedFloat = bigintToFloat(totalInvested, denomInfo.decimals);

          const currentValueDenom = bigintToFloat(currentShares, 18) * currentSharePrice;

          // Framing A: Simple P&L — current value vs total deposited (ignores redemptions)
          const simplePnlDenom = currentValueDenom - investedFloat;
          const simplePnlPct = investedFloat > 0
            ? (simplePnlDenom / investedFloat) * 100
            : 0;

          // Framing B: Share-price P&L — weighted avg entry price vs current
          const sharesForEntry = costBasis.method === "direct"
            ? bigintToFloat(sharesBoughtByAddr.get(addr) ?? 0n, 18)
            : bigintToFloat(costBasis.sharesAccountedFor, 18);
          const weightedAvgEntryPrice = sharesForEntry > 0
            ? investedFloat / sharesForEntry
            : currentSharePrice;
          const sharePricePnlPct = weightedAvgEntryPrice > 0
            ? ((currentSharePrice - weightedAvgEntryPrice) / weightedAvgEntryPrice) * 100
            : 0;

          // Framing C: Comprehensive P&L — unrealized + estimated realized
          const estimatedRealized = totalSharesBurnedFloat * currentSharePrice;
          const realizedBigint = BigInt(
            Math.floor(estimatedRealized * 10 ** denomInfo.decimals)
          );
          const unrealizedValue = currentValueDenom;
          const comprehensivePnlDenom =
            unrealizedValue + estimatedRealized - investedFloat;
          const comprehensivePnlPct = investedFloat > 0
            ? (comprehensivePnlDenom / investedFloat) * 100
            : 0;

          const deposits: DepositEvent[] = mints.map((m) => ({
            txHash: m.txHash,
            blockNumber: m.blockNumber,
            timestamp: m.timestamp,
            caller: ZERO_ADDRESS,
            buyer: m.to,
            investmentAmount: 0n,
            sharesIssued: m.shares,
            sharesReceived: m.shares,
          }));

          const redemptions: RedeemEvent[] = burns.map((b) => ({
            txHash: b.txHash,
            blockNumber: b.blockNumber,
            timestamp: b.timestamp,
            redeemer: b.from,
            recipient: b.from,
            sharesQuantity: b.shares,
          }));

          pnls.push({
            address: addr,
            deposits,
            redemptions,
            totalInvested,
            totalSharesBought: totalSharesMinted,
            totalSharesRedeemed: totalSharesBurned,
            currentShares,
            costBasis,
            currentValueDenominated: currentValueDenom,
            simplePnlDenominated: simplePnlDenom,
            simplePnlPct,
            weightedAvgEntryPrice,
            currentSharePrice,
            sharePricePnlPct,
            realizedValue: realizedBigint,
            unrealizedValue,
            comprehensivePnlDenominated: comprehensivePnlDenom,
            comprehensivePnlPct,
            inProfit: costBasis.method === "fee_recipient"
              ? currentValueDenom > 0           // pure fee: any value = profit
              : costBasis.isFeeRecipient
                ? currentValueDenom > investedFloat  // hybrid: fee shares boost value
                : simplePnlPct > 0,
          });
        }

        // Aggregate stats: include depositors with investment cost basis (exclude pure fee recipients and unknown)
        // Dust threshold: 0.001 shares (1e15 wei) — filters out rounding remnants from transfers
        const DUST_THRESHOLD = 10n ** 15n;
        const allActive = pnls.filter((p) => p.currentShares > DUST_THRESHOLD);
        const withCostBasis = allActive.filter((p) =>
          p.costBasis.method !== "unknown" && p.costBasis.method !== "fee_recipient" && p.totalInvested > 0n
        );
        const returns = withCostBasis.map((p) => p.simplePnlPct).sort((a, b) => a - b);

        const quartile = (arr: number[], q: number): number => {
          if (arr.length === 0) return 0;
          const pos = (arr.length - 1) * q;
          const base = Math.floor(pos);
          const rest = pos - base;
          return arr[base + 1] != null
            ? arr[base] + rest * (arr[base + 1] - arr[base])
            : arr[base];
        };

        // Cost basis breakdown for active holders
        const breakdown: Record<CostBasisMethod, number> = { direct: 0, inherited: 0, transfer_price: 0, fee_recipient: 0, unknown: 0 };
        for (const p of allActive) {
          breakdown[p.costBasis.method]++;
        }

        const summary: ProfitAnalysisSummary = {
          totalDepositors: pnls.length,
          activeDepositors: allActive.length,
          inProfitCount: withCostBasis.filter((p) => p.inProfit).length,
          atLossCount: withCostBasis.filter((p) => !p.inProfit).length,
          medianReturnPct: quartile(returns, 0.5),
          meanReturnPct:
            returns.length > 0
              ? returns.reduce((a, b) => a + b, 0) / returns.length
              : 0,
          bestReturnPct: returns.length > 0 ? returns[returns.length - 1] : 0,
          worstReturnPct: returns.length > 0 ? returns[0] : 0,
          quartiles: {
            q25: quartile(returns, 0.25),
            q50: quartile(returns, 0.5),
            q75: quartile(returns, 0.75),
          },
          depositorPnLs: pnls,
          costBasisBreakdown: breakdown,
        };

        const hints = formatProfitHints(summary);
        const text = [
          formatProfitAnalysis(summary, denomInfo.symbol, denomInfo.decimals),
          ...(hints.length > 0
            ? ["--- Observations ---", ...hints.map((h) => `• ${h}`), ""]
            : []),
          `Realized gains (framing C) are estimated using current share price — actual`,
          `redemption proceeds may differ based on share price at time of exit.`,
          "",
          dissolutionCondition("analyze_depositor_profit"),
          nextSteps("analyze_depositor_profit"),
        ].join("\n");

        return { content: [{ type: "text" as const, text }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            {
              type: "text" as const,
              text: `Error analyzing depositor profit: ${msg}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
