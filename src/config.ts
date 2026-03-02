import { z } from "zod";

// ── Vault Identity ──────────────────────────────────────────────────────────
export const VAULT_PROXY = "0xf8939c149de1f55472bf43db9233bb82c55477a5";
export const COMPTROLLER_PROXY = "0xb74D973BBb5b13332Af387734Db19aE9877C03e6";
export const VAULT_CREATOR = "0xa1bfe20d842991c57fad3f03d591ce0f97d6e48f";
export const VAULT_CREATION_BLOCK = 15_909_000; // approximate block for Nov 6, 2022

// ── RPC ─────────────────────────────────────────────────────────────────────
export const DEFAULT_RPC_URL = "https://ethereum-rpc.publicnode.com";
export const FALLBACK_RPC_URLS = [
  "https://rpc.ankr.com/eth",
  "https://1rpc.io/eth",
  "https://eth.llamarpc.com",
];
export const FETCH_TIMEOUT_MS = 15_000;
export const MAX_RETRIES = 1;
export const RETRY_DELAY_MS = 1_000;

// ── Subgraph ────────────────────────────────────────────────────────────────
export const ENZYME_SUBGRAPH_URL =
  "https://api.thegraph.com/subgraphs/name/enzymefinance/enzyme-core";

// ── DefiLlama ───────────────────────────────────────────────────────────────
export const DEFILLAMA_PRICES_URL = "https://coins.llama.fi/prices/current";

// ── Function Selectors (verified via keccak256 + 4byte.directory) ───────────
export const SELECTORS = {
  // Standard ERC-20
  name: "0x06fdde03",
  symbol: "0x95d89b41",
  decimals: "0x313ce567",
  totalSupply: "0x18160ddd",
  balanceOf: "0x70a08231", // balanceOf(address)

  // VaultProxy (VaultLib)
  getAccessor: "0x5a53e348",
  getTrackedAssets: "0xc4b97370",
  getOwner: "0x893d20e8",

  // ComptrollerProxy (ComptrollerLib)
  calcGav: "0x56cff99f",
  calcGrossShareValue: "0xda72503c",
  getDenominationAsset: "0xe269c3d6",

  // VaultProxy — External Positions
  getActiveExternalPositions: "0xb8b7f147",

  // External Position contracts
  getManagedAssets: "0x80daddb8",
  getExternalPositionType: "0x12bc0a44",
} as const;

// ── Enzyme External Position Type IDs ────────────────────────────────────────
export const EXTERNAL_POSITION_TYPES: Record<number, string> = {
  0: "CompoundDebt",
  1: "UniswapV3Liquidity",
  2: "AaveV2Debt",
  3: "AaveV3Debt",
  4: "ConvexVotingPosition",
  5: "TheGraphDelegation",
  6: "MapleLiquidity",
  7: "LidoStaking",
  8: "KilnStaking",
  9: "ArbitraryLoan",
  10: "ConvexVotingV2",
};

// ── Event Topics (full keccak256 hashes) ────────────────────────────────────
export const EVENT_TOPICS = {
  // SharesBought(address indexed buyer, uint256 investmentAmount, uint256 sharesIssued, uint256 sharesReceived)
  // Verified from on-chain deposit tx receipts on ComptrollerProxy
  SharesBought:
    "0x849165c18b9d0fb161bcb145e4ab523d350e5c98f1dbbb1960331e7ee3ca6767",
  // Transfer(address indexed from, address indexed to, uint256 value) — standard ERC-20
  Transfer:
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
} as const;

// ── Cache TTLs ──────────────────────────────────────────────────────────────
export const CACHE_TTL = {
  vaultState: 30_000, // 30s
  tokenPrices: 300_000, // 5min
  eventScan: 600_000, // 10min
} as const;

// ── Zod Schemas (reused in tool parameter definitions) ──────────────────────
export const EVM_ADDRESS = z
  .string()
  .regex(/^0x[a-fA-F0-9]{40}$/, "Invalid EVM address (must be 0x + 40 hex chars)");

// ── Ethereum Constants ──────────────────────────────────────────────────────
export const ETH_DECIMALS = 18;
export const BLOCKS_PER_DAY = 7_200; // ~12s block time
export const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";

// ── Helper ──────────────────────────────────────────────────────────────────
export function resolveRpcUrl(): string {
  return process.env.ETH_RPC_URL || DEFAULT_RPC_URL;
}
