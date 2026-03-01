import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const TOPICS: Record<string, string> = {
  vault_mechanics: `Enzyme Vault Mechanics

An Enzyme vault is a two-contract system on Ethereum:

1. VaultProxy (permanent address) — an ERC-20 token representing shares in the vault.
   Every depositor receives shares proportional to their deposit. The VaultProxy also
   holds tracked assets (ERC-20 tokens) that comprise the portfolio.

2. ComptrollerProxy (changeable, accessed via getAccessor()) — the logic contract that
   manages accounting, fee settlement, and integration with DeFi adapters. When Enzyme
   releases a new protocol version, the ComptrollerProxy can be migrated while the
   VaultProxy (and its shares) remain unchanged.

Key on-chain reads:
- calcGav() on ComptrollerProxy → Gross Asset Value (total value of all tracked assets + external positions)
- calcGrossShareValue() → GAV / totalSupply = value per share BEFORE fee deductions
- getDenominationAsset() → the "unit of account" token (e.g., WETH, USDC) in which GAV and share prices are quoted
- getTrackedAssets() on VaultProxy → list of ERC-20 addresses the vault holds

GAV vs NAV:
- GAV = gross value of everything the vault holds
- NAV = GAV minus accrued but unsettled fees (management fee, performance fee)
- calcGrossShareValue uses GAV (before fees). There is no public calcNetShareValue in v4.
- The difference matters: when fees are settled, shares are minted to the fee recipient,
  diluting existing shareholders. The share price itself doesn't drop — new shares appear.`,

  share_lifecycle: `Share Lifecycle in Enzyme Vaults

Deposit (buyShares):
1. Depositor sends denomination asset (e.g., WETH) to the ComptrollerProxy
2. ComptrollerProxy calculates how many shares to mint: shares = investmentAmount / currentSharePrice
3. Shares are minted on the VaultProxy and sent to the depositor (or buyer)
4. Event emitted: SharesBought(caller, buyer, investmentAmount, sharesIssued, sharesReceived)
   - sharesIssued >= sharesReceived (difference goes to entrance fee if configured)

Redemption (redeemSharesInKind / redeemSharesForSpecificAssets):
1. Depositor burns their shares on the VaultProxy
2. They receive a proportional slice of the vault's tracked assets (in-kind) or specific requested assets
3. Event emitted: SharesRedeemed(redeemer, recipient, sharesQuantity, receivedAssets, receivedAssetQuantities)
   - Exit fees (if any) reduce the shares actually redeemed

Transfer:
- Shares are standard ERC-20 tokens and can be transferred between addresses
- This complicates P&L tracking: a depositor who received shares via transfer has no SharesBought event
- The vault manager can configure a "shares action timelock" preventing immediate transfer after purchase

Fee Settlement:
- Management fees accrue continuously and are settled by minting new shares to the fee recipient
- Performance fees crystallize periodically, also by minting new shares
- This dilutes all existing shareholders proportionally
- Fee settlement does NOT change the share price — it changes the share count`,

  fee_models: `Enzyme Fee Models

Enzyme supports several fee types, all configured at vault creation:

1. Management Fee (continuous):
   - Accrues based on time elapsed since last settlement
   - Rate is annualized (e.g., 1% = 1% of GAV per year)
   - Settled by minting new shares to the fee recipient
   - No minimum period — can be settled at any time

2. Performance Fee (crystallization):
   - Charged on gains above a high-water mark
   - Crystallizes at configurable intervals
   - Only charged when share price exceeds previous high
   - Also settled by minting shares to fee recipient

3. Entrance Rate (burn or direct):
   - Charged on deposits — a percentage of shares minted
   - Burn: excess shares are burned (benefits all existing shareholders)
   - Direct: excess shares go to the fee recipient

4. Exit Rate (burn or direct):
   - Charged on redemptions — a percentage of shares redeemed
   - Same burn vs. direct mechanics as entrance fee

5. Protocol Fee:
   - Enzyme's own fee, separate from vault-specific fees
   - Applied on top of other fees

Impact on P&L:
- Depositors' returns are net of all fees
- Share price tracks GROSS value, but share dilution captures fee impact
- To calculate true depositor return: compare (shares × share_price) at entry vs current`,

  denomination_asset: `Denomination Asset in Enzyme

Every Enzyme vault has a denomination asset — the token used as the "unit of account."

Role:
- GAV, share price, and all accounting values are quoted in this token
- Deposits must be made in the denomination asset (or routed through an adapter)
- The denomination asset is set at vault creation and cannot be changed

Common choices:
- WETH (Wrapped Ether) — most common for ETH-native vaults
- USDC — for USD-denominated accounting
- WBTC — for Bitcoin-focused vaults

Price oracle trust:
- Enzyme uses Chainlink and other oracles to price tracked assets IN TERMS OF the denomination asset
- If the oracle for a tracked asset fails, calcGav() may revert or return stale data
- The priceIsValid flag in the API indicates whether the oracle price is fresh

USD conversion:
- When denomination is WETH, all GAV/share_price values are in ETH terms
- To get USD: multiply by the ETH/USD price (fetched separately from DefiLlama)
- This means USD-denominated returns reflect BOTH vault alpha AND denomination asset price movement
- This conflation is intentional — separating them requires comparing against a denomination-asset benchmark`,

  depositor_analysis: `Analyzing Depositor Profitability

Three framings of profit/loss (generative friction — each valid, each incomplete):

(A) Simple P&L:
  P&L = current_value - total_deposited
  - Ignores partial redemptions already taken
  - Useful as a "quick health check"
  - Misleading for depositors who've redeemed some shares: they look unprofitable because
    their current value is low, even though they already extracted gains

(B) Share-price P&L:
  weighted_avg_entry_price = sum(investmentAmount) / sum(sharesReceived)
  P&L% = (current_share_price / weighted_avg_entry_price - 1) × 100
  - Accounts for DCA / multiple deposits at different prices
  - Agnostic to whether they've redeemed — purely measures "was their timing good?"
  - Doesn't capture fee impact unless fees were settled between deposits

(C) Comprehensive P&L:
  P&L = (unrealized + realized) - total_invested
  unrealized = current_shares × current_share_price
  realized = estimated value received from all redemptions
  - Most complete picture
  - But: realized value estimation is imperfect — we know shares burned, but
    redeemSharesForSpecificAssets may have given different value than the share price implied
  - This is the framing used for "in profit" / "at loss" classification

Why three framings?
- A depositor who deposited 10 ETH, withdrew 12 ETH, and holds 0 shares:
  (A) says -10 ETH (misleading — they already took profit)
  (B) says +20% (correct — they bought cheap)
  (C) says +2 ETH (correct — net gain)
- Each framing reveals something the others hide

Cost Basis Classification:
Each depositor's cost basis is classified by how it was determined:
- "direct" (high confidence): On-chain SharesBought events on ComptrollerProxy — actual investment amounts
- "inherited" (medium confidence): Shares traced back to a direct depositor via Transfer events.
  Uses the sender's weighted-average entry price, which averages across all their purchases.
  Multi-hop chains (A→B→C) drop to low confidence as averaging compounds.
- "transfer_price" (low confidence): No traceable source; estimated using linear interpolation
  between inception share price (1.0) and current price based on the transfer block number.
  Does not capture non-linear price movements.
- "fee_recipient" (high confidence): Address receives share mints during other depositors'
  transactions (management fee, performance fee, entrance fee settlements). Detected by
  appearing as a mint recipient in >=3 deposit transactions without ever being a SharesBought buyer.
  No capital invested — all shares are earned. Current value = pure fee earnings.
- "unknown" (low confidence): Cannot determine. May be shares from before the event scan range.

Each classification carries its own dissolution condition — a stated limitation that
explains when and how it could be wrong.`,

  workflow_routing: `Workflow Routing — How Tools Compose

Goal: "Quick vault overview for a video"
  → get_youtube_dashboard
  → Drill into anything interesting via the tools it references

Goal: "Are my users making money?"
  → analyze_depositor_profit
  → This calls get_vault_depositors internally, so you get both
  → Cross-reference with get_vault_performance for context on WHY returns are what they are

Goal: "What does the vault hold right now?"
  → get_vault_portfolio
  → Follow up with get_vault_activities to see what trades got us here

Goal: "Who's invested and how much?"
  → get_vault_depositors
  → Follow up with analyze_depositor_profit for P&L per depositor

Goal: "What happened recently?"
  → get_vault_activities (default: last ~30 days)
  → Cross-reference large deposits/redemptions with get_vault_depositors

Goal: "How has the vault performed?"
  → get_vault_performance for historical share price and drawdowns
  → Cross-reference with analyze_depositor_profit to see how performance translates to depositor returns

Key design principle: no single tool tells the full story.
get_vault_portfolio shows WHAT is held. get_vault_activities shows HOW it got there.
analyze_depositor_profit shows WHO benefits. get_vault_performance shows WHEN changes happened.
Combining tools reveals patterns that no individual tool can surface alone.`,
};

const TOPIC_NAMES = Object.keys(TOPICS) as [string, ...string[]];

export function register(server: McpServer): void {
  server.tool(
    "get_protocol_context",
    `Get essential Enzyme vault mechanics needed for correct reasoning about vault data.

This is the foundational knowledge layer. Call this BEFORE interpreting data from other tools
if you're unfamiliar with Enzyme Finance vault architecture.

Available topics: ${TOPIC_NAMES.join(", ")}
Omit the topic parameter to get all topics at once.

Key concept: Enzyme vaults are ERC-20 share tokens backed by a managed portfolio.
Share price = GAV / totalSupply. Fees are taken by minting new shares (dilution, not price reduction).`,
    {
      topic: z
        .enum(TOPIC_NAMES)
        .optional()
        .describe(`Specific topic. Options: ${TOPIC_NAMES.join(", ")}. Omit for all.`),
    },
    async ({ topic }) => {
      if (topic) {
        return { content: [{ type: "text" as const, text: TOPICS[topic] }] };
      }
      const text = Object.entries(TOPICS)
        .map(([, v]) => v)
        .join("\n\n---\n\n");
      return { content: [{ type: "text" as const, text }] };
    }
  );
}
