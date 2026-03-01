import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  VAULT_CREATION_BLOCK,
  BLOCKS_PER_DAY,
  ZERO_ADDRESS,
} from "../config.js";
import {
  fetchShareTransfers,
  fetchCurrentBlock,
  fetchDenominationAssetInfo,
  fetchBlockTimestamp,
  bigintToFloat,
} from "../api.js";
import type { VaultActivity } from "../types.js";
import {
  formatActivity,
  formatActivityHints,
  nextSteps,
} from "../formatters.js";

export function register(server: McpServer): void {
  server.tool(
    "get_vault_activities",
    `Get recent on-chain activity for the Finanzgoblin Enzyme vault.

Scans SharesBought, SharesRedeemed, and Transfer events on the vault contracts.
Default: last ~30 days of activity. Configurable via days_back parameter.

Activity types:
- DEPOSIT: Someone invested denomination asset and received shares
- REDEEM: Someone burned shares and received vault assets back
- TRANSFER: Shares moved between addresses (not a deposit/redemption)

Competing interpretations (generative friction):
When you see a large redemption, it could indicate:
(A) Profit-taking — depositor is cashing out gains
(B) Portfolio rebalancing — moving capital to other opportunities
(C) Loss-cutting — depositor giving up on the vault
Cross-reference with analyze_depositor_profit to determine which framing fits.

When you see a cluster of deposits, it could indicate:
(A) Growing confidence in vault strategy
(B) Response to marketing/content push
(C) Single whale accumulating via multiple transactions
Check get_vault_depositors for concentration patterns.`,
    {
      days_back: z
        .number()
        .int()
        .min(1)
        .max(365)
        .default(30)
        .describe("How many days of history to scan. Default: 30."),
      activity_type: z
        .enum(["all", "deposit", "redemption", "transfer"])
        .default("all")
        .describe("Filter by activity type. Default: all."),
    },
    async ({ days_back, activity_type }) => {
      try {
        const denomInfo = await fetchDenominationAssetInfo();
        const currentBlock = await fetchCurrentBlock();
        const fromBlock = Math.max(
          VAULT_CREATION_BLOCK,
          currentBlock - days_back * BLOCKS_PER_DAY
        );

        // Fetch all Transfer events on VaultProxy (catches everything)
        const transfers = await fetchShareTransfers(fromBlock);

        // Convert to VaultActivity
        const activities: VaultActivity[] = [];
        for (const t of transfers) {
          let type: "deposit" | "redemption" | "transfer";
          if (t.type === "mint") type = "deposit";
          else if (t.type === "burn") type = "redemption";
          else type = "transfer";

          // Apply filter
          if (activity_type !== "all" && type !== activity_type) continue;

          const activity: VaultActivity = {
            type,
            txHash: t.txHash,
            blockNumber: t.blockNumber,
            timestamp: null,
            from: t.from,
            to: t.to,
          };

          if (type === "deposit") {
            activity.sharesReceived = t.shares;
          } else if (type === "redemption") {
            activity.sharesRedeemed = t.shares;
          } else {
            activity.sharesTransferred = t.shares;
          }

          activities.push(activity);
        }

        // Sort by block number descending (most recent first)
        activities.sort((a, b) => b.blockNumber - a.blockNumber);

        // Fetch timestamps for the most recent activities (best-effort, limit to 20)
        const toFetchTimestamps = activities.slice(0, 20);
        const timestamps = await Promise.allSettled(
          toFetchTimestamps.map((a) => fetchBlockTimestamp(a.blockNumber))
        );
        for (let i = 0; i < toFetchTimestamps.length; i++) {
          if (timestamps[i].status === "fulfilled") {
            toFetchTimestamps[i].timestamp = (timestamps[i] as PromiseFulfilledResult<number | null>).value;
          }
        }

        if (activities.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: [
                  `No ${activity_type === "all" ? "" : activity_type + " "}activity found in the last ${days_back} days.`,
                  "",
                  "Suggestions:",
                  "• Try a larger days_back value to scan further back",
                  "• Use get_vault_depositors to check if the vault has any depositors",
                  "• Use get_vault_details for current vault state",
                ].join("\n"),
              },
            ],
          };
        }

        const hints = formatActivityHints(activities);
        const lines: string[] = [
          `=== Vault Activity (last ${days_back} days) ===`,
          `Blocks scanned: ${fromBlock} → ${currentBlock}`,
          `Total events: ${activities.length}`,
          `  Deposits: ${activities.filter((a) => a.type === "deposit").length}`,
          `  Redemptions: ${activities.filter((a) => a.type === "redemption").length}`,
          `  Transfers: ${activities.filter((a) => a.type === "transfer").length}`,
          ``,
          `--- Recent Activity (newest first) ---`,
          ``,
        ];

        for (const act of activities.slice(0, 50)) {
          lines.push(formatActivity(act, denomInfo.symbol));
        }

        if (activities.length > 50) {
          lines.push(`\n... and ${activities.length - 50} more events`);
        }

        if (hints.length > 0) {
          lines.push("", "--- Observations ---");
          for (const h of hints) lines.push(`• ${h}`);
        }

        lines.push(nextSteps("get_vault_activities"));

        return { content: [{ type: "text" as const, text: lines.join("\n") }] };
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        return {
          content: [
            { type: "text" as const, text: `Error fetching activities: ${msg}` },
          ],
          isError: true,
        };
      }
    }
  );
}
