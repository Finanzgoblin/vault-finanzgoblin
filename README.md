# Enzyme Vault MCP Server — FNZGB

MCP server providing read-only on-chain analytics for the **Finanzgoblin Enzyme vault** (FNZGB) on Ethereum mainnet. Built with the [Model Context Protocol](https://modelcontextprotocol.io/) SDK, following **Open Emergence** architecture.

All data is fetched directly from on-chain (raw RPC calls) and public APIs (DefiLlama, The Graph). No API keys required.

## Vault

| Field | Value |
|-------|-------|
| VaultProxy | `0xf8939c149de1f55472bf43db9233bb82c55477a5` |
| ComptrollerProxy | `0xb74D973BBb5b13332Af387734Db19aE9877C03e6` |
| Denomination Asset | USDC (6 decimals) |
| Created | November 6, 2022 |
| Owner | `0xa1bfe20d842991c57fad3f03d591ce0f97d6e48f` |

## Setup

### Prerequisites

- Node.js >= 18
- Claude Desktop (or any MCP-compatible client)

### Install & Build

```bash
npm install
npm run build
```

### Claude Desktop Configuration

Add to your `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "enzyme-vault": {
      "command": "node",
      "args": ["C:/Users/User/Desktop/vault_finanzgoblin/build/index.js"]
    }
  }
}
```

Restart Claude Desktop after saving.

### Optional: Custom RPC

Set `ETH_RPC_URL` to use your own Ethereum RPC endpoint. Defaults to `ethereum-rpc.publicnode.com` with fallbacks to ankr, 1rpc, and llamarpc.

## Tools

9 tools across 4 Open Emergence layers:

### Layer 1 — Protocol Context

| Tool | Description |
|------|-------------|
| `get_protocol_context` | Enzyme vault mechanics (vault architecture, share lifecycle, fee models, denomination asset, depositor analysis, workflow routing). Call first if unfamiliar with Enzyme. |

### Layer 2 — Data Tools

| Tool | Description |
|------|-------------|
| `get_vault_details` | Live vault state — GAV, share price, total shares, denomination asset, owner |
| `get_vault_portfolio` | Current tracked ERC-20 holdings with per-asset USD values via DefiLlama |
| `get_external_positions` | External DeFi positions — vlCVX (Convex voting), Aave, Uniswap V3 LP. Reads `getActiveExternalPositions()` + `getManagedAssets()` per position |
| `get_vault_depositors` | All depositors with current share balances and ownership % |
| `get_vault_activities` | Deposit/redemption/transfer history (configurable lookback, default 30 days) |
| `get_vault_performance` | Historical share price, returns since inception, max drawdown |

### Layer 3 — Analysis

| Tool | Description |
|------|-------------|
| `analyze_depositor_profit` | Per-depositor P&L with three competing framings (Simple, Share-price, Comprehensive) and cost basis classification |

### Layer 4 — Composition

| Tool | Description |
|------|-------------|
| `get_youtube_dashboard` | Presentation-ready summary combining vault state, portfolio, depositor health, recent activity, and AI talking points |

## Architecture

### Data Sources

- **Ethereum RPC** — raw `eth_call` and `eth_getLogs` (no web3 libraries)
- **DefiLlama** — USD prices for tracked assets
- **Enzyme Subgraph** — historical share price data points

### Event Scanning

- **SharesBought** events on ComptrollerProxy — actual investment amounts per depositor
- **Transfer** events on VaultProxy — share mints, burns, and peer-to-peer transfers (primary depositor discovery mechanism)

### Cost Basis Classification

Not all share holders have direct deposit events. The server classifies each depositor's cost basis:

| Method | Confidence | Description |
|--------|------------|-------------|
| `direct` | High | On-chain SharesBought events — actual investment amounts |
| `inherited` | Medium/Low | Traced back to a direct depositor via Transfer chain (BFS). Multi-hop chains drop to low confidence. |
| `transfer_price` | Low | No traceable source; estimated via linear interpolation between inception and current price based on block number |
| `unknown` | Low | Cannot determine — typically fee shares minted without corresponding deposits |

Each classification carries a stated dissolution condition explaining when and how it could be wrong.

### Caching

| Data | TTL |
|------|-----|
| Vault state | 30s |
| Token prices | 5min |
| Event scans | 10min |

## Design Principles

From **The Hard Theorem** / Open Emergence:

- **Teach mechanics, not conclusions** — Protocol context provides callable knowledge so the LLM understands what it's looking at
- **Generative friction** — Three competing P&L framings, each valid, each incomplete. Disagreement between them reveals something.
- **Every structure carries its dissolution condition** — Cost basis classifications state their own limitations
- **No single tool tells the full story** — Tools compose. Portfolio shows _what_, Activities show _how_, Depositors show _who_, Performance shows _when_.

## Project Structure

```
src/
  index.ts          — MCP server entry point, tool registration
  config.ts         — Vault addresses, RPC config, selectors, event topics
  types.ts          — TypeScript interfaces for all domain objects
  api.ts            — Raw RPC calls, event fetching, DefiLlama/subgraph clients
  formatters.ts     — Human-readable output formatting
  tools/
    context.ts      — get_protocol_context (Layer 1)
    vault.ts        — get_vault_details
    portfolio.ts    — get_vault_portfolio
    depositors.ts   — get_vault_depositors, analyze_depositor_profit, buildCostBasisMap
    activity.ts     — get_vault_activities
    performance.ts  — get_vault_performance
    dashboard.ts    — get_youtube_dashboard
    external-positions.ts — get_external_positions
```

## License

MIT
