import {
  SELECTORS,
  EVENT_TOPICS,
  VAULT_PROXY,
  COMPTROLLER_PROXY,
  VAULT_CREATION_BLOCK,
  CACHE_TTL,
  FETCH_TIMEOUT_MS,
  MAX_RETRIES,
  RETRY_DELAY_MS,
  DEFILLAMA_PRICES_URL,
  ENZYME_SUBGRAPH_URL,
  ZERO_ADDRESS,
  FALLBACK_RPC_URLS,
  EXTERNAL_POSITION_TYPES,
  resolveRpcUrl,
} from "./config.js";
import type {
  VaultState,
  TrackedAsset,
  DenominationAssetInfo,
  RawEventLog,
  ShareTransfer,
  SharesBoughtEvent,
  CacheEntry,
  ExternalPosition,
  ExternalPositionAsset,
} from "./types.js";

// ── Retry Logic ─────────────────────────────────────────────────────────────

function isRetryable(err: unknown): boolean {
  if (err instanceof Error) {
    const msg = err.message.toLowerCase();
    return (
      msg.includes("econnreset") ||
      msg.includes("econnrefused") ||
      msg.includes("etimedout") ||
      msg.includes("aborterror") ||
      msg.includes("fetch failed") ||
      msg.includes("network")
    );
  }
  return false;
}

function isRateLimited(err: unknown): boolean {
  return err instanceof Error && err.message.includes("429");
}

async function fetchWithRetry(fn: () => Promise<Response>): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const res = await fn();
      if (res.status === 429 || res.status >= 500) {
        throw new Error(`HTTP ${res.status}`);
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < MAX_RETRIES && (isRetryable(err) || isRateLimited(err))) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastError;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchWithRetry(() =>
      fetch(url, { ...init, signal: controller.signal })
    );
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}: ${await res.text().catch(() => "")}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timeout);
  }
}

// ── RPC Helpers (raw eth_call, no web3 libraries) ───────────────────────────

let _currentRpcIndex = -1; // -1 means use primary

function getCurrentRpcUrl(): string {
  if (_currentRpcIndex < 0) return resolveRpcUrl();
  return FALLBACK_RPC_URLS[_currentRpcIndex] ?? resolveRpcUrl();
}

function rotateFallbackRpc(): void {
  _currentRpcIndex++;
  if (_currentRpcIndex >= FALLBACK_RPC_URLS.length) {
    _currentRpcIndex = -1; // wrap around to primary
  }
}

async function ethCall(to: string, data: string): Promise<string> {
  const maxAttempts = FALLBACK_RPC_URLS.length + 1; // primary + all fallbacks
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rpcUrl = getCurrentRpcUrl();
    try {
      const body = {
        jsonrpc: "2.0",
        method: "eth_call",
        params: [{ to, data }, "latest"],
        id: 1,
      };
      const result = await fetchJson<{ result?: string; error?: { message: string } }>(
        rpcUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      );
      if (result.error) {
        throw new Error(`RPC error: ${result.error.message}`);
      }
      return result.result ?? "0x";
    } catch (err) {
      lastError = err;
      console.error(`RPC ${rpcUrl} failed (attempt ${attempt + 1}/${maxAttempts}): ${err}`);
      rotateFallbackRpc();
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  throw lastError;
}

async function ethGetLogs(
  address: string,
  topics: (string | null)[],
  fromBlock: number,
  toBlock: number | "latest"
): Promise<RawEventLog[]> {
  const maxAttempts = FALLBACK_RPC_URLS.length + 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rpcUrl = getCurrentRpcUrl();
    try {
      const body = {
        jsonrpc: "2.0",
        method: "eth_getLogs",
        params: [
          {
            address,
            topics,
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: toBlock === "latest" ? "latest" : `0x${toBlock.toString(16)}`,
          },
        ],
        id: 1,
      };
      const result = await fetchJson<{ result?: RawEventLog[]; error?: { message: string } }>(
        rpcUrl,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }
      );
      if (result.error) {
        throw new Error(`RPC getLogs error: ${result.error.message}`);
      }
      return result.result ?? [];
    } catch (err) {
      lastError = err;
      rotateFallbackRpc();
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  throw lastError;
}

async function ethBlockNumber(): Promise<number> {
  const maxAttempts = FALLBACK_RPC_URLS.length + 1;
  let lastError: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rpcUrl = getCurrentRpcUrl();
    try {
      const body = { jsonrpc: "2.0", method: "eth_blockNumber", params: [], id: 1 };
      const result = await fetchJson<{ result?: string }>(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return parseInt(result.result ?? "0x0", 16);
    } catch (err) {
      lastError = err;
      rotateFallbackRpc();
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  throw lastError;
}

async function ethGetBlockTimestamp(blockNumber: number): Promise<number | null> {
  const rpcUrl = getCurrentRpcUrl();
  const body = {
    jsonrpc: "2.0",
    method: "eth_getBlockByNumber",
    params: [`0x${blockNumber.toString(16)}`, false],
    id: 1,
  };
  try {
    const result = await fetchJson<{ result?: { timestamp?: string } }>(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (result.result?.timestamp) {
      return parseInt(result.result.timestamp, 16);
    }
    return null;
  } catch {
    return null;
  }
}

// ── ABI Encoding/Decoding Helpers ───────────────────────────────────────────

function padAddress(addr: string): string {
  return "0x" + addr.toLowerCase().replace("0x", "").padStart(64, "0");
}

export function readWord(hex: string, wordIndex: number): string {
  const start = 2 + wordIndex * 64; // skip "0x"
  return hex.slice(start, start + 64);
}

export function wordToAddress(word: string): string {
  return "0x" + word.slice(24);
}

export function wordToUint256(word: string): bigint {
  return BigInt("0x" + word);
}

function decodeString(hex: string): string {
  if (hex === "0x" || hex.length < 130) return "";
  // ABI-encoded string: offset (32 bytes) + length (32 bytes) + data
  const offsetWord = readWord(hex, 0);
  const offset = Number(BigInt("0x" + offsetWord));
  const lengthStart = 2 + offset * 2;
  const lengthWord = hex.slice(lengthStart, lengthStart + 64);
  const strLen = Number(BigInt("0x" + lengthWord));
  const dataStart = lengthStart + 64;
  const dataHex = hex.slice(dataStart, dataStart + strLen * 2);
  return Buffer.from(dataHex, "hex").toString("utf8");
}

function decodeAddressArray(hex: string): string[] {
  if (hex === "0x" || hex.length < 130) return [];
  // ABI-encoded dynamic array: offset (32 bytes) + length (32 bytes) + elements
  const offsetWord = readWord(hex, 0);
  const offset = Number(BigInt("0x" + offsetWord));
  const arrayStart = offset; // in words
  const lengthWord = readWord(hex, arrayStart / 32);
  const count = Number(BigInt("0x" + lengthWord));
  const addresses: string[] = [];
  for (let i = 0; i < count; i++) {
    const word = readWord(hex, arrayStart / 32 + 1 + i);
    addresses.push(wordToAddress(word));
  }
  return addresses;
}

// ── Caching ─────────────────────────────────────────────────────────────────

const _vaultStateCache: { entry: CacheEntry<VaultState> | null; inflight: Promise<VaultState> | null } = {
  entry: null,
  inflight: null,
};

const _priceCache = new Map<string, CacheEntry<Map<string, number>>>();
const _priceInflight = new Map<string, Promise<Map<string, number>>>();


function isCacheValid<T>(entry: CacheEntry<T> | null | undefined, ttl: number): entry is CacheEntry<T> {
  return entry != null && Date.now() - entry.ts < ttl;
}

// ── Public API: Vault State ─────────────────────────────────────────────────

export async function fetchVaultState(): Promise<VaultState> {
  if (isCacheValid(_vaultStateCache.entry, CACHE_TTL.vaultState)) {
    return _vaultStateCache.entry.data;
  }
  if (_vaultStateCache.inflight) return _vaultStateCache.inflight;

  const promise = _fetchVaultStateImpl();
  _vaultStateCache.inflight = promise;
  try {
    const data = await promise;
    _vaultStateCache.entry = { data, ts: Date.now() };
    return data;
  } finally {
    _vaultStateCache.inflight = null;
  }
}

async function _fetchVaultStateImpl(): Promise<VaultState> {
  // Parallel reads on VaultProxy
  const [nameHex, symbolHex, totalSupplyHex, accessorHex, ownerHex, trackedHex] =
    await Promise.all([
      ethCall(VAULT_PROXY, SELECTORS.name),
      ethCall(VAULT_PROXY, SELECTORS.symbol),
      ethCall(VAULT_PROXY, SELECTORS.totalSupply),
      ethCall(VAULT_PROXY, SELECTORS.getAccessor),
      ethCall(VAULT_PROXY, SELECTORS.getOwner),
      ethCall(VAULT_PROXY, SELECTORS.getTrackedAssets),
    ]);

  const accessor = wordToAddress(readWord(accessorHex, 0));

  // Parallel reads on ComptrollerProxy
  const [gavHex, grossShareValueHex, denomHex] = await Promise.all([
    ethCall(accessor, SELECTORS.calcGav),
    ethCall(accessor, SELECTORS.calcGrossShareValue),
    ethCall(accessor, SELECTORS.getDenominationAsset),
  ]);

  const trackedAssets = decodeAddressArray(trackedHex);

  return {
    name: decodeString(nameHex),
    symbol: decodeString(symbolHex),
    totalSupply: wordToUint256(readWord(totalSupplyHex, 0)),
    gav: wordToUint256(readWord(gavHex, 0)),
    grossShareValue: wordToUint256(readWord(grossShareValueHex, 0)),
    denominationAsset: wordToAddress(readWord(denomHex, 0)),
    owner: wordToAddress(readWord(ownerHex, 0)),
    accessor,
    trackedAssetCount: trackedAssets.length,
  };
}

// ── Public API: Tracked Assets ──────────────────────────────────────────────

export async function fetchTrackedAssets(): Promise<string[]> {
  const hex = await ethCall(VAULT_PROXY, SELECTORS.getTrackedAssets);
  return decodeAddressArray(hex);
}

export async function fetchAssetDetails(assetAddress: string): Promise<{
  name: string;
  symbol: string;
  decimals: number;
  balance: bigint;
}> {
  const [nameHex, symbolHex, decimalsHex, balanceHex] = await Promise.all([
    ethCall(assetAddress, SELECTORS.name).catch(() => "0x"),
    ethCall(assetAddress, SELECTORS.symbol).catch(() => "0x"),
    ethCall(assetAddress, SELECTORS.decimals).catch(() => "0x0000000000000000000000000000000000000000000000000000000000000012"),
    ethCall(assetAddress, SELECTORS.balanceOf + padAddress(VAULT_PROXY).slice(2)),
  ]);

  return {
    name: decodeString(nameHex) || "Unknown",
    symbol: decodeString(symbolHex) || "???",
    decimals: Number(wordToUint256(readWord(decimalsHex, 0))),
    balance: wordToUint256(readWord(balanceHex, 0)),
  };
}

export async function fetchAllTrackedAssets(): Promise<TrackedAsset[]> {
  const addresses = await fetchTrackedAssets();
  const details = await Promise.allSettled(
    addresses.map(async (addr) => {
      const d = await fetchAssetDetails(addr);
      return { address: addr.toLowerCase(), ...d };
    })
  );

  const assets: TrackedAsset[] = [];
  for (const result of details) {
    if (result.status === "fulfilled") {
      assets.push({
        ...result.value,
        priceUsd: null,
        valueUsd: null,
      });
    }
  }
  return assets;
}

// ── Public API: Denomination Asset Info ──────────────────────────────────────

export async function fetchDenominationAssetInfo(): Promise<DenominationAssetInfo> {
  const state = await fetchVaultState();
  const d = await fetchAssetDetails(state.denominationAsset);
  const prices = await fetchTokenPrices([state.denominationAsset]);
  return {
    address: state.denominationAsset,
    name: d.name,
    symbol: d.symbol,
    decimals: d.decimals,
    priceUsd: prices.get(state.denominationAsset.toLowerCase()) ?? null,
  };
}

// ── Public API: Token Prices (DefiLlama) ────────────────────────────────────

export async function fetchTokenPrices(addresses: string[]): Promise<Map<string, number>> {
  if (addresses.length === 0) return new Map();

  const cacheKey = addresses.map((a) => a.toLowerCase()).sort().join(",");

  const cached = _priceCache.get(cacheKey);
  if (isCacheValid(cached, CACHE_TTL.tokenPrices)) return cached.data;

  const inflight = _priceInflight.get(cacheKey);
  if (inflight) return inflight;

  const promise = _fetchTokenPricesImpl(addresses);
  _priceInflight.set(cacheKey, promise);
  try {
    const data = await promise;
    _priceCache.set(cacheKey, { data, ts: Date.now() });
    return data;
  } finally {
    _priceInflight.delete(cacheKey);
  }
}

async function _fetchTokenPricesImpl(addresses: string[]): Promise<Map<string, number>> {
  const coins = addresses.map((a) => `ethereum:${a.toLowerCase()}`).join(",");
  const url = `${DEFILLAMA_PRICES_URL}/${encodeURIComponent(coins)}`;
  try {
    const data = await fetchJson<{ coins: Record<string, { price?: number }> }>(url);
    const result = new Map<string, number>();
    for (const [key, val] of Object.entries(data.coins)) {
      if (val.price != null) {
        const addr = key.replace("ethereum:", "").toLowerCase();
        result.set(addr, val.price);
      }
    }
    return result;
  } catch {
    return new Map();
  }
}

// ── Public API: Depositor Share Balance ──────────────────────────────────────

export async function fetchShareBalance(depositorAddress: string): Promise<bigint> {
  const calldata = SELECTORS.balanceOf + padAddress(depositorAddress).slice(2);
  const hex = await ethCall(VAULT_PROXY, calldata);
  return wordToUint256(readWord(hex, 0));
}

// ── Public API: Event Scanning ──────────────────────────────────────────────

export async function fetchTransferEvents(
  fromBlock?: number,
  toBlock?: number | "latest"
): Promise<RawEventLog[]> {
  const from = fromBlock ?? VAULT_CREATION_BLOCK;
  const to = toBlock ?? "latest";
  return fetchLogsChunked(VAULT_PROXY, [EVENT_TOPICS.Transfer], from, to);
}

// ── Public API: Parsed Share Transfers (primary depositor discovery) ─────────

export async function fetchShareTransfers(
  fromBlock?: number,
  toBlock?: number | "latest"
): Promise<ShareTransfer[]> {
  const logs = await fetchTransferEvents(fromBlock, toBlock);
  return logs.map((log) => {
    // Topics from RPC include "0x" prefix — strip it before wordToAddress
    const fromTopic = (log.topics[1] ?? "").replace(/^0x/, "");
    const toTopic = (log.topics[2] ?? "").replace(/^0x/, "");
    const from = wordToAddress(fromTopic);
    const to = wordToAddress(toTopic);
    const shares = wordToUint256(readWord(log.data, 0));
    const isMint = from === ZERO_ADDRESS;
    const isBurn = to === ZERO_ADDRESS;
    return {
      txHash: log.transactionHash,
      blockNumber: parseInt(log.blockNumber, 16),
      timestamp: null,
      from,
      to,
      shares,
      type: isMint ? "mint" as const : isBurn ? "burn" as const : "transfer" as const,
    };
  });
}

export async function fetchAllHolderAddresses(
  fromBlock?: number
): Promise<Set<string>> {
  const transfers = await fetchShareTransfers(fromBlock);
  const addresses = new Set<string>();
  for (const t of transfers) {
    if (t.from !== ZERO_ADDRESS) addresses.add(t.from.toLowerCase());
    if (t.to !== ZERO_ADDRESS) addresses.add(t.to.toLowerCase());
  }
  return addresses;
}

// ── Public API: SharesBought Events (from ComptrollerProxy) ─────────────────

let sharesBoughtCache: CacheEntry<SharesBoughtEvent[]> | null = null;

export async function fetchSharesBoughtEvents(): Promise<SharesBoughtEvent[]> {
  if (sharesBoughtCache && Date.now() - sharesBoughtCache.ts < CACHE_TTL.eventScan) {
    return sharesBoughtCache.data;
  }

  const logs = await fetchLogsChunked(
    COMPTROLLER_PROXY,
    [EVENT_TOPICS.SharesBought],
    VAULT_CREATION_BLOCK,
    "latest"
  );

  const events: SharesBoughtEvent[] = logs.map((log) => {
    const buyerTopic = (log.topics[1] ?? "").replace(/^0x/, "");
    const buyer = wordToAddress(buyerTopic);
    const data = log.data.replace(/^0x/, "");
    const investmentAmount = wordToUint256(data.slice(0, 64));
    const sharesIssued = wordToUint256(data.slice(64, 128));
    const sharesReceived = wordToUint256(data.slice(128, 192));

    return {
      txHash: log.transactionHash,
      blockNumber: parseInt(log.blockNumber, 16),
      buyer: buyer.toLowerCase(),
      investmentAmount,
      sharesIssued,
      sharesReceived,
    };
  });

  sharesBoughtCache = { data: events, ts: Date.now() };
  return events;
}

// ── Chunked Log Fetching (handles large block ranges) ───────────────────────

async function fetchLogsChunked(
  address: string,
  topics: (string | null)[],
  fromBlock: number,
  toBlock: number | "latest"
): Promise<RawEventLog[]> {
  const currentBlock = toBlock === "latest" ? await ethBlockNumber() : toBlock;
  const CHUNK_SIZE = 50_000; // most public RPCs allow 50k blocks per getLogs
  const allLogs: RawEventLog[] = [];

  for (let start = fromBlock; start <= currentBlock; start += CHUNK_SIZE) {
    const end = Math.min(start + CHUNK_SIZE - 1, currentBlock);
    try {
      const logs = await ethGetLogs(address, topics, start, end);
      allLogs.push(...logs);
    } catch (err) {
      // If chunk fails, try smaller chunks
      if (CHUNK_SIZE > 10_000) {
        const smallChunk = 10_000;
        for (let s = start; s <= end; s += smallChunk) {
          const e = Math.min(s + smallChunk - 1, end);
          try {
            const logs = await ethGetLogs(address, topics, s, e);
            allLogs.push(...logs);
          } catch {
            console.error(`Skipping block range ${s}-${e}: ${err}`);
          }
        }
      } else {
        console.error(`Skipping block range ${start}-${end}: ${err}`);
      }
    }
  }
  return allLogs;
}

// ── Public API: Block Timestamp ─────────────────────────────────────────────

export async function fetchBlockTimestamp(blockNumber: number): Promise<number | null> {
  return ethGetBlockTimestamp(blockNumber);
}

export async function fetchCurrentBlock(): Promise<number> {
  return ethBlockNumber();
}

// ── Public API: Subgraph Queries ────────────────────────────────────────────

export async function querySubgraph<T>(query: string): Promise<T> {
  const result = await fetchJson<{ data?: T; errors?: Array<{ message: string }> }>(
    ENZYME_SUBGRAPH_URL,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    }
  );
  if (result.errors?.length) {
    throw new Error(`Subgraph error: ${result.errors[0].message}`);
  }
  if (!result.data) {
    throw new Error("Subgraph returned no data");
  }
  return result.data;
}

// ── Public API: External Positions ───────────────────────────────────────────

export async function fetchExternalPositions(): Promise<ExternalPosition[]> {
  // 1. Get active external position addresses from VaultProxy
  const positionsHex = await ethCall(VAULT_PROXY, SELECTORS.getActiveExternalPositions);
  const positionAddresses = decodeAddressArray(positionsHex);

  if (positionAddresses.length === 0) return [];

  // 2. For each position, fetch type and managed assets in parallel
  const positions = await Promise.all(
    positionAddresses.map(async (posAddr): Promise<ExternalPosition> => {
      const [typeHex, managedHex] = await Promise.all([
        ethCall(posAddr, SELECTORS.getExternalPositionType),
        ethCall(posAddr, SELECTORS.getManagedAssets),
      ]);

      const typeId = Number(wordToUint256(readWord(typeHex, 0)));
      const typeName = EXTERNAL_POSITION_TYPES[typeId] ?? `Unknown(${typeId})`;

      // Decode getManagedAssets() → (address[] assets_, uint256[] amounts_)
      const { assets: assetAddrs, amounts } = decodeTwoArrays(managedHex);

      // 3. Fetch token details for each managed asset
      const managedAssets: ExternalPositionAsset[] = await Promise.all(
        assetAddrs.map(async (assetAddr, i): Promise<ExternalPositionAsset> => {
          const details = await fetchAssetDetails(assetAddr).catch(() => ({
            name: "Unknown",
            symbol: "???",
            decimals: 18,
            balance: 0n, // not used here
          }));
          return {
            address: assetAddr.toLowerCase(),
            name: details.name,
            symbol: details.symbol,
            decimals: details.decimals,
            amount: amounts[i] ?? 0n,
            priceUsd: null,
            valueUsd: null,
          };
        })
      );

      return {
        address: posAddr.toLowerCase(),
        typeId,
        typeName,
        managedAssets,
        totalValueUsd: 0,
      };
    })
  );

  // 4. Fetch USD prices for all managed assets
  const allAssetAddrs = positions.flatMap((p) =>
    p.managedAssets.map((a) => a.address)
  );
  if (allAssetAddrs.length > 0) {
    const prices = await fetchTokenPrices(allAssetAddrs);
    for (const pos of positions) {
      let posTotal = 0;
      for (const asset of pos.managedAssets) {
        const price = prices.get(asset.address);
        if (price != null) {
          asset.priceUsd = price;
          asset.valueUsd = bigintToFloat(asset.amount, asset.decimals) * price;
          posTotal += asset.valueUsd;
        }
      }
      pos.totalValueUsd = posTotal;
    }
  }

  return positions;
}

// Decode ABI return of (address[], uint256[]) — two dynamic arrays
function decodeTwoArrays(hex: string): { assets: string[]; amounts: bigint[] } {
  if (!hex || hex === "0x" || hex.length < 130) return { assets: [], amounts: [] };

  const assetsOffset = Number(wordToUint256(readWord(hex, 0))); // bytes
  const amountsOffset = Number(wordToUint256(readWord(hex, 1))); // bytes

  const assetsLenWord = assetsOffset / 32;
  const assetsCount = Number(wordToUint256(readWord(hex, assetsLenWord)));
  const assets: string[] = [];
  for (let i = 0; i < assetsCount; i++) {
    assets.push(wordToAddress(readWord(hex, assetsLenWord + 1 + i)));
  }

  const amountsLenWord = amountsOffset / 32;
  const amountsCount = Number(wordToUint256(readWord(hex, amountsLenWord)));
  const amounts: bigint[] = [];
  for (let i = 0; i < amountsCount; i++) {
    amounts.push(wordToUint256(readWord(hex, amountsLenWord + 1 + i)));
  }

  return { assets, amounts };
}

// ── Public API: BigInt Formatting Helpers ────────────────────────────────────

export function bigintToFloat(value: bigint, decimals: number): number {
  const divisor = 10n ** BigInt(decimals);
  const integerPart = value / divisor;
  const fractionalPart = value % divisor;
  const fractionalStr = fractionalPart.toString().padStart(decimals, "0");
  return parseFloat(`${integerPart}.${fractionalStr}`);
}
