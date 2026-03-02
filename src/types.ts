// ── Vault State (from on-chain reads) ───────────────────────────────────────

export interface VaultState {
  name: string;
  symbol: string;
  totalSupply: bigint; // total shares (18 decimals)
  gav: bigint; // gross asset value in denomination asset
  grossShareValue: bigint; // per-share value in denomination asset
  denominationAsset: string; // denomination token address
  owner: string;
  accessor: string; // ComptrollerProxy address
  trackedAssetCount: number;
}

export interface TrackedAsset {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  balance: bigint; // vault's balance of this token
  priceUsd: number | null; // from DefiLlama
  valueUsd: number | null; // balance × price
}

export interface DenominationAssetInfo {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  priceUsd: number | null;
}

// ── Portfolio ───────────────────────────────────────────────────────────────

export interface PortfolioSnapshot {
  vaultAddress: string;
  timestamp: number;
  assets: TrackedAsset[];
  totalValueUsd: number;
  unpricedAssets: string[]; // addresses that DefiLlama couldn't price
  gavDenominated: number; // GAV in denomination asset terms
  sharePrice: number; // gross share value in denomination asset terms
}

// ── Depositors ──────────────────────────────────────────────────────────────

export interface Depositor {
  address: string;
  currentShares: bigint;
  currentValueDenominated: number; // shares × share price (denomination asset)
  currentValueUsd: number | null;
  ownershipPct: number;
  firstDepositBlock: number;
  firstDepositTimestamp: number | null;
}

export interface DepositEvent {
  txHash: string;
  blockNumber: number;
  timestamp: number | null;
  caller: string;
  buyer: string;
  investmentAmount: bigint; // in denomination asset
  sharesIssued: bigint;
  sharesReceived: bigint;
}

export interface RedeemEvent {
  txHash: string;
  blockNumber: number;
  timestamp: number | null;
  redeemer: string;
  recipient: string;
  sharesQuantity: bigint;
}

// ── Share Transfer (parsed from ERC-20 Transfer events on VaultProxy) ───────

export interface ShareTransfer {
  txHash: string;
  blockNumber: number;
  timestamp: number | null;
  from: string;
  to: string;
  shares: bigint;
  type: "mint" | "burn" | "transfer"; // mint=from 0x0, burn=to 0x0, transfer=between addresses
}

// ── SharesBought Event (from ComptrollerProxy) ──────────────────────────────

export interface SharesBoughtEvent {
  txHash: string;
  blockNumber: number;
  buyer: string;
  investmentAmount: bigint; // in denomination asset (USDC, 6 decimals)
  sharesIssued: bigint;     // total shares minted (18 decimals)
  sharesReceived: bigint;   // shares buyer received after entrance fee (18 decimals)
}

// ── Cost Basis Classification ────────────────────────────────────────────────

export type CostBasisMethod = "direct" | "inherited" | "transfer_price" | "fee_recipient" | "unknown";

export interface CostBasisInfo {
  method: CostBasisMethod;
  confidence: "high" | "medium" | "low";
  sourceAddress?: string;        // for "inherited": who we inherited from
  estimatedInvested: bigint;     // computed cost basis in denomination asset
  sharesAccountedFor: bigint;    // how many shares this cost basis covers
  limitations: string;           // dissolution condition for this classification
  isFeeRecipient?: boolean;      // true if address also receives fee settlement mints
  feeSharesMinted?: bigint;      // shares from fee settlements (no cost basis)
}

// ── Depositor Profit Analysis ───────────────────────────────────────────────

export interface DepositorPnL {
  address: string;
  deposits: DepositEvent[];
  redemptions: RedeemEvent[];
  totalInvested: bigint; // sum of all investmentAmounts (denomination asset)
  totalSharesBought: bigint;
  totalSharesRedeemed: bigint;
  currentShares: bigint;
  // Cost basis classification
  costBasis: CostBasisInfo;
  // Framing A: Simple P&L (current value - total deposited, ignoring redemptions already taken)
  currentValueDenominated: number;
  simplePnlDenominated: number;
  simplePnlPct: number;
  // Framing B: Share-price P&L (weighted avg entry price vs current)
  weightedAvgEntryPrice: number; // denomination asset per share
  currentSharePrice: number;
  sharePricePnlPct: number;
  // Framing C: Comprehensive P&L (unrealized + realized)
  realizedValue: bigint; // value received from redemptions (estimated)
  unrealizedValue: number; // current shares × current share price
  comprehensivePnlDenominated: number;
  comprehensivePnlPct: number;
  // Status
  inProfit: boolean;
}

export interface ProfitAnalysisSummary {
  totalDepositors: number;
  activeDepositors: number; // still holding shares
  inProfitCount: number;
  atLossCount: number;
  medianReturnPct: number;
  meanReturnPct: number;
  bestReturnPct: number;
  worstReturnPct: number;
  quartiles: { q25: number; q50: number; q75: number };
  depositorPnLs: DepositorPnL[];
  costBasisBreakdown: Record<CostBasisMethod, number>;
}

// ── Activities ──────────────────────────────────────────────────────────────

export type ActivityType = "deposit" | "redemption" | "transfer";

export interface VaultActivity {
  type: ActivityType;
  txHash: string;
  blockNumber: number;
  timestamp: number | null;
  from: string;
  to: string;
  // For deposits
  investmentAmount?: bigint;
  sharesIssued?: bigint;
  sharesReceived?: bigint;
  // For redemptions
  sharesRedeemed?: bigint;
  // For transfers
  sharesTransferred?: bigint;
}

// ── Performance ─────────────────────────────────────────────────────────────

export interface PerformancePoint {
  timestamp: number;
  blockNumber: number;
  grossShareValue: number; // in denomination asset
  gav: number; // in denomination asset
  totalShares: number;
}

export interface PerformanceAnalysis {
  points: PerformancePoint[];
  returnSinceInception: number; // as percentage
  maxDrawdownPct: number;
  maxDrawdownFrom: number | null; // timestamp of peak before drawdown
  maxDrawdownTo: number | null; // timestamp of trough
  currentSharePrice: number;
  inceptionSharePrice: number;
  coveragePct: number; // what % of vault lifetime is covered by data
}

// ── YouTube Dashboard ───────────────────────────────────────────────────────

export interface DashboardData {
  vault: VaultState;
  denominationInfo: DenominationAssetInfo;
  portfolio: PortfolioSnapshot;
  depositorHealth: {
    total: number;
    active: number;
    inProfit: number;
    profitRatio: number;
  };
  recentActivity: VaultActivity[];
  talkingPoints: string[];
}

// ── External Positions ──────────────────────────────────────────────────────

export interface ExternalPositionAsset {
  address: string;
  name: string;
  symbol: string;
  decimals: number;
  amount: bigint;
  priceUsd: number | null;
  valueUsd: number | null;
}

export interface ExternalPosition {
  address: string;
  typeId: number;
  typeName: string;
  managedAssets: ExternalPositionAsset[];
  totalValueUsd: number;
}

export interface ExternalPositionsSnapshot {
  vaultAddress: string;
  timestamp: number;
  positions: ExternalPosition[];
  totalValueUsd: number;
  unpricedAssets: string[];
}

// ── Raw RPC Types ───────────────────────────────────────────────────────────

export interface RawEventLog {
  address: string;
  topics: string[];
  data: string;
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
}

// ── Cache Entry ─────────────────────────────────────────────────────────────

export interface CacheEntry<T> {
  data: T;
  ts: number;
}
