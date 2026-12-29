import {
  createPublicClient,
  defineChain,
  http,
  fallback,
  erc20Abi,
  formatUnits,
  encodeFunctionData,
  isAddress,
  type Address,
  type Hex,
} from 'viem'
import {
  giwaSepoliaAutoRouteDeployment,
  ammoraLaunchFactoryV4Abi,
  ammoraLaunchPoolV4Abi,
  AmmoraDataApiClient,
  AmmoraV4LaunchCurveClient,
} from '@ammora-protocol/sdk'

/** Ammora Data API (SDK README "Launchpad discovery" surface). */
export const DATA_API_URL =
  typeof window !== 'undefined'
    ? `${window.location.origin}/api/data`
    : 'https://ammora-giwa-sepolia-data.fly.dev'

/**
 * Slipstream — standalone Ammora exchange.
 *
 * Every contract address below comes from the SDK deployment object
 * (`giwaSepoliaAutoRouteDeployment`), never from a hardcoded literal.
 * The single labelled exception is BUILDER_WALLET: a public address used
 * only to flag "builder wallet connected" in the UI. It is never a
 * recipient, spender, or signer by default.
 */
export const SDK_VERSION = '0.4.2' // pinned exact in package.json
export const BUILDER_WALLET: Address = '0xe1fdf2daebbdb262c8269de28f8e55d20077e466'

export const deployment = giwaSepoliaAutoRouteDeployment
export const CHAIN_ID = deployment.chain.id
export const CHAIN_NAME = deployment.chain.name
export const RPC_URL = deployment.chain.rpcUrls[0]
export const EXPLORER = deployment.chain.blockExplorerUrl ?? ''
export const FACTORY = deployment.contracts.launch.factory as Address
export const FEE_POLICY = deployment.contracts.launch.feePolicy as Address
export const CONFIG_REGISTRY = deployment.contracts.launch.configRegistry as Address
export const WETH = deployment.contracts.tokens.wrappedNative as Address

export const giwaSepolia = defineChain({
  id: CHAIN_ID,
  name: CHAIN_NAME,
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: { default: { http: [RPC_URL] } },
  blockExplorers: { default: { name: 'GIWA Explorer', url: EXPLORER } },
  contracts: {
    multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' },
  },
})

export const publicClient = createPublicClient({
  chain: giwaSepolia,
  batch: { multicall: true },
  // JSON-RPC batching collapses parallel enrichment/quote reads into one
  // HTTP round trip; generous timeout for slow networks.
  // Browser: same-origin /api/rpc proxy first (some mobile networks fail
  // direct cross-origin RPC calls), direct RPC as fallback. Node
  // (live-check script): direct RPC only.
  transport:
    typeof window !== 'undefined'
      ? fallback([
          http(`${window.location.origin}/api/rpc`, { batch: true, timeout: 60_000, retryCount: 1 }),
          http(RPC_URL, { batch: true, timeout: 60_000, retryCount: 2 }),
        ])
      : http(RPC_URL, { batch: true, timeout: 60_000, retryCount: 2 }),
})

/** SDK curve client for one launch curve (state / quote / plan / migrate). */
export function curveClient(curve: Address): AmmoraV4LaunchCurveClient {
  return new AmmoraV4LaunchCurveClient(publicClient, curve, {
    launchFactory: FACTORY,
    feePolicy: FEE_POLICY,
  })
}

export interface Launch {
  token: Address
  curve: Address
  creator: Address
  configId: bigint
  name: string
  symbol: string
  decimals: number
  quoteReserve: bigint
  baseReserve: bigint
  migrationQuoteThreshold: bigint
  migrationBaseThreshold: bigint
  feeBps: number
  statusCode: number
  blockNumber: bigint
  /** True when loaded via paste-a-curve rather than factory discovery. */
  pasted?: boolean
}

/**
 * Curve status per the SDK graduation lifecycle guide:
 * 1 Trading, 2 ReadyToMigrate, 3 Migrated. Anything else is shown raw.
 */
export function statusLabel(code: number): string {
  switch (code) {
    case 1:
      return 'Trading'
    case 2:
      return 'Ready to migrate'
    case 3:
      return 'Migrated'
    default:
      return `Status ${code}`
  }
}

export function statusExplanation(code: number): string {
  switch (code) {
    case 1:
      return 'This curve is trading — quotes and swaps are live.'
    case 2:
      return 'The terminal fill completed and this curve is ready to migrate to its ARL pool. Curve swaps are closed; anyone can send the permissionless migrate() transaction below.'
    case 3:
      return 'This launch has graduated — its canonical ARL pool exists and curve swaps are closed. Trade the graduated pool instead.'
    default:
      return `This curve reports status ${code}, which is not a trading state Slipstream recognises. Swaps are disabled rather than guessed.`
  }
}

/** Config #6 is blocked per Ammora graduation guidance (see README). */
export const BLOCKED_CONFIG_ID = 6n
/** Fee above this is flagged as unusually high in the UI. */
export const HIGH_FEE_BPS = 500

export interface SafetyFlag {
  level: 'bad' | 'warn'
  text: string
}

export function safetyFlags(l: Launch): SafetyFlag[] {
  const flags: SafetyFlag[] = []
  if (l.configId === BLOCKED_CONFIG_ID) {
    flags.push({
      level: 'bad',
      text: 'Config #6 — blocked per Ammora guidance: this policy can sell all base inventory and fail migration. Do not trade this curve.',
    })
  }
  if (l.feeBps > HIGH_FEE_BPS) {
    flags.push({
      level: 'warn',
      text: `Curve fee is ${(l.feeBps / 100).toFixed(2)}% — unusually high. Check the quote carefully before signing.`,
    })
  }
  if (l.statusCode === 2) {
    flags.push({ level: 'warn', text: 'Ready to migrate — curve trading is closed until migration completes.' })
  }
  if (l.statusCode === 3) {
    flags.push({ level: 'warn', text: 'Migrated — this token now trades on its graduated ARL pool, not this curve.' })
  }
  return flags
}

const launchCreatedEvent = ammoraLaunchFactoryV4Abi.find(
  (x) => x.type === 'event' && x.name === 'LaunchCreated',
) as never

interface Candidate {
  token: Address
  curve: Address
  creator: Address
  configId: bigint
  blockNumber: bigint
  pasted?: boolean
}

async function enrichLaunch(a: Candidate): Promise<Launch> {
  const [name, symbol, decimals, quoteReserve, baseReserve, migQ, migB, feeBps, statusCode] =
    await Promise.all([
      publicClient.readContract({ address: a.token, abi: erc20Abi, functionName: 'name' }).catch(() => 'Unknown'),
      publicClient.readContract({ address: a.token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '???'),
      // Decimals/status/fee/reserves are required reads: if they fail the
      // launch is dropped by the caller rather than shown with fake values.
      publicClient.readContract({ address: a.token, abi: erc20Abi, functionName: 'decimals' }),
      publicClient.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'quoteReserve' }),
      publicClient.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'baseReserve' }),
      publicClient.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'migrationQuoteThreshold' }),
      publicClient.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'migrationBaseThreshold' }),
      publicClient.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'currentFeeBps' }),
      publicClient.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'status' }),
    ])
  return {
    token: a.token,
    curve: a.curve,
    creator: a.creator,
    configId: a.configId,
    name: String(name),
    symbol: String(symbol),
    decimals: Number(decimals),
    quoteReserve: quoteReserve as bigint,
    baseReserve: baseReserve as bigint,
    migrationQuoteThreshold: migQ as bigint,
    migrationBaseThreshold: migB as bigint,
    feeBps: Number(feeBps),
    statusCode: Number(statusCode),
    blockNumber: a.blockNumber,
    pasted: a.pasted,
  }
}

export interface DiscoveryResult {
  launches: Launch[]
  head: bigint
  source: 'data-api' | 'log-scan'
  /** Honest human-readable provenance for the UI. */
  sourceNote: string
}

async function enrichAll(items: Candidate[], target = items.length): Promise<Launch[]> {
  const out: Launch[] = []
  let tried = 0
  // Enrich in batches of exactly the shortfall, backfilling from the
  // rest of the candidate pool when curves drop out: the pool is already
  // fetched (the newest log chunk alone held 159 launches on 2026-12-29,
  // the Data API page up to 2x the target), so a transient RPC drop on
  // a few curves must not shrink the radar below the target — or hide
  // the curve closest to graduation — while older candidates sit unused.
  // Backfill batches only run after failures, so the happy path costs
  // exactly one batch. A batch with zero successes means a systemic RPC
  // failure, not per-curve drops: stop instead of burning the pool (and
  // a retry delay per batch) on candidates that will fail the same way.
  while (out.length < target && tried < items.length) {
    const batchItems = items.slice(tried, tried + (target - out.length))
    tried += batchItems.length
    const got = new Map<number, Launch>()
    let pending = batchItems.map((item, idx) => ({ item, idx }))
    // All reads in parallel — viem batch transport collapses them into a
    // few HTTP round trips. One retry pass for transient RPC drops;
    // curves still unreadable are skipped, never invented. Successes are
    // re-ordered to candidate order: a curve that only landed on the
    // retry pass must not sink below older launches in the list.
    for (let pass = 0; pass < 2 && pending.length > 0; pass++) {
      if (pass > 0) await new Promise((r) => setTimeout(r, 1500))
      const batch = await Promise.allSettled(pending.map(({ item }) => enrichLaunch(item)))
      const failed: typeof pending = []
      batch.forEach((r, j) => {
        if (r.status === 'fulfilled') got.set(pending[j].idx, r.value)
        else failed.push(pending[j])
      })
      pending = failed
    }
    const batchOut = [...got.entries()].sort((a, b) => a[0] - b[0]).map(([, l]) => l)
    out.push(...batchOut)
    if (batchOut.length === 0) break
  }
  return out
}

/**
 * Primary discovery: Ammora Data API via the SDK client (the README's
 * intended surface), short abort timeout, paginated. The API only
 * supplies candidate identities — every graduation/status/reserve value
 * shown or traded on is re-read on-chain per curve in enrichLaunch.
 */
async function discoverViaDataApi(maxLaunches: number): Promise<Launch[]> {
  const client = new AmmoraDataApiClient(DATA_API_URL)
  const controller = new AbortController()
  // 1.5s: the log-scan fallback (wave + enrichment) measures ~1.1s and
  // re-reads the same on-chain values, so waiting longer than this for a
  // slow/dead Data API only delays first paint. A healthy API that
  // answers inside the window still wins; a slower one falls back.
  const timer = setTimeout(() => controller.abort(), 1500)
  try {
    const items: Awaited<ReturnType<typeof client.getLaunches>>['items'] = []
    let cursor: string | undefined
    for (let page = 0; page < 4 && items.length < maxLaunches * 2; page++) {
      const res = await client.getLaunches({
        chainId: BigInt(CHAIN_ID),
        cursor,
        signal: controller.signal,
      })
      items.push(...res.items)
      if (!res.nextCursor) break
      cursor = res.nextCursor
    }
    const seen = new Set<string>()
    const candidates = items
      .filter((i) => i.protocolVersion === 4 && !i.blacklisted && isAddress(i.curveAddress))
      .sort((a, b) => Number(BigInt(b.createdBlock) - BigInt(a.createdBlock)))
      // Pool is 2x the target so enrichAll can backfill dropped curves;
      // duplicates would waste reads and double-list a curve.
      .filter((i) => {
        const key = i.curveAddress.toLowerCase()
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, maxLaunches * 2)
      .map((i) => ({
        token: i.address,
        curve: i.curveAddress,
        creator: i.creatorAddress,
        configId: BigInt(i.configId),
        blockNumber: BigInt(i.createdBlock),
      }))
    if (candidates.length === 0) throw new Error('Data API returned no V4 launches')
    return enrichAll(candidates, maxLaunches)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fallback discovery: scan LaunchCreated logs from the SDK V4 factory
 * backwards in 10k-block chunks (the GIWA RPC getLogs limit).
 */
type LaunchLog = { args: Record<string, unknown>; blockNumber: bigint | null }

function fetchLaunchChunk(from: bigint, to: bigint): Promise<LaunchLog[]> {
  return publicClient.getLogs({
    address: FACTORY,
    event: launchCreatedEvent,
    fromBlock: from,
    toBlock: to,
  }) as Promise<unknown> as Promise<LaunchLog[]>
}

async function discoverViaLogScan(
  maxLaunches: number,
  maxChunks: number,
  head: bigint,
  onProgress?: (scanned: number, found: number) => void,
): Promise<{ launches: Launch[]; scannedChunks: number; fromBlock: bigint }> {
  const logs: LaunchLog[] = []
  let chunks = 0
  let fromBlock = head
  const startBlock = BigInt(deployment.startBlock ?? 0n)
  // Newest chunk first, alone: at current launch rates it holds far more
  // than maxLaunches (114 in the newest 10k blocks on 2026-12-23), so the
  // old always-6-chunk wave fetched ~900 logs / 6 requests (1.3–2.9s)
  // where 1 request (0.3–1.1s) already had enough — and one failed older
  // chunk killed discovery outright via Promise.all. Only if the newest
  // chunk is short do we widen to parallel waves of 6 (60k blocks).
  let waveTop = head
  let waveSize = 1
  while (chunks < maxChunks && waveTop > startBlock && logs.length < maxLaunches) {
    const ranges: { from: bigint; to: bigint }[] = []
    let to = waveTop
    for (let i = 0; i < waveSize && chunks + ranges.length < maxChunks && to > startBlock; i++) {
      const from = to - 9999n > startBlock ? to - 9999n : startBlock
      ranges.push({ from, to })
      if (from === startBlock) break
      to = from - 1n
    }
    const results = await Promise.allSettled(ranges.map((r) => fetchLaunchChunk(r.from, r.to)))
    // Newest-first: a failed chunk is only fatal if the newer chunks do
    // not already hold maxLaunches — otherwise older history is moot and
    // must not fail (or silently gap) the newest-24 list.
    let scannedTo = fromBlock
    for (let i = 0; i < results.length; i++) {
      const r = results[i]
      if (r.status === 'rejected') {
        if (logs.length >= maxLaunches) break
        throw r.reason
      }
      logs.unshift(...r.value)
      chunks++
      scannedTo = ranges[i].from
      if (logs.length >= maxLaunches) break
    }
    fromBlock = scannedTo
    onProgress?.(chunks, logs.length)
    if (fromBlock === startBlock) break
    waveTop = fromBlock - 1n
    waveSize = 6
  }
  // Pool is 2x the target (already fetched — the newest chunk usually
  // holds far more) so enrichAll can backfill curves that drop out on
  // transient RPC failures instead of shrinking the radar.
  const recent = logs
    .slice(-maxLaunches * 2)
    .reverse()
    .map((log) => {
      const a = log.args as { token: Address; curve: Address; creator: Address; configId: bigint }
      return { ...a, blockNumber: log.blockNumber ?? 0n }
    })
  return { launches: await enrichAll(recent, maxLaunches), scannedChunks: chunks, fromBlock }
}

/**
 * Discover launches: Data API primary (1.5s abort), LaunchCreated log scan
 * fallback. Either way, all displayed/traded values are on-chain reads.
 */
export async function discoverLaunches(
  maxLaunches = 24,
  maxChunks = 120,
  onProgress?: (scanned: number, found: number) => void,
): Promise<DiscoveryResult> {
  // Head block runs concurrently with the Data API attempt: it is only
  // needed for the log-scan range and the provenance note, and awaiting
  // it first serialised a full RPC round trip ahead of discovery.
  const headPromise = publicClient.getBlockNumber()
  headPromise.catch(() => {}) // awaited below; avoid unhandled rejection
  // The log scan runs speculatively, concurrently with the Data API
  // attempt — not just its newest chunk. The API has been down since
  // mid-Dec, and its 1.5s abort otherwise sits serially ahead of the
  // fallback's enrichment (~0.63s for 24 curves measured 2026-12-29),
  // so first paint waited abort + enrich for no reason. If the API
  // answers inside its window its result wins and the speculative scan
  // (batched multicall reads) is discarded; if it does not, the scan is
  // usually already done. Progress is buffered until the fallback is
  // actually chosen, so the UI never claims a fallback that may not run.
  let fallbackChosen = false
  let bufferedProgress: [number, number] | null = null
  const logScanPromise = headPromise.then((head) =>
    discoverViaLogScan(maxLaunches, maxChunks, head, (c, f) => {
      bufferedProgress = [c, f]
      if (fallbackChosen) onProgress?.(c, f)
    }),
  )
  logScanPromise.catch(() => {}) // awaited on the fallback path only
  try {
    onProgress?.(0, 0)
    const launches = await discoverViaDataApi(maxLaunches)
    if (launches.length === 0) throw new Error('Data API candidates could not be read on-chain')
    // Head is provenance only on this path: a failed head read must not
    // throw away launches the API + on-chain enrichment already proved.
    const head = await headPromise.catch(() => null)
    return {
      launches,
      head: head ?? launches.reduce((m, l) => (l.blockNumber > m ? l.blockNumber : m), 0n),
      source: 'data-api',
      sourceNote:
        head !== null
          ? `Discovery: Ammora Data API (SDK AmmoraDataApiClient), ${launches.length} V4 launches; graduation/status/reserves re-read on-chain at head block ${head.toString()}.`
          : `Discovery: Ammora Data API (SDK AmmoraDataApiClient), ${launches.length} V4 launches; graduation/status/reserves re-read on-chain (head block read failed).`,
    }
  } catch (apiError) {
    fallbackChosen = true
    if (bufferedProgress) onProgress?.(bufferedProgress[0], bufferedProgress[1])
    const { launches, scannedChunks, fromBlock } = await logScanPromise
    const head = await headPromise
    return {
      launches,
      head,
      source: 'log-scan',
      sourceNote: `Discovery: Data API unavailable (${apiError instanceof Error ? apiError.message.slice(0, 80) : 'error'}), fell back to LaunchCreated log scan of factory ${shortAddr(FACTORY)} — blocks ${fromBlock.toString()}–${head.toString()} (${scannedChunks} × 10k chunks), ${launches.length} launches enriched with live on-chain reads.`,
    }
  }
}

/**
 * Load one curve by address (paste-a-curve / deep link). Uses the SDK
 * curve client, which authenticates provenance and fee-policy binding,
 * so an arbitrary contract that merely mimics the pool ABI is rejected.
 */
export async function loadCurveByAddress(curve: string): Promise<Launch> {
  if (!isAddress(curve)) throw new Error('That is not a valid EVM address.')
  const state = await curveClient(curve).getState()
  return enrichLaunch({
    token: state.baseToken,
    curve,
    creator: state.creator,
    configId: state.configId,
    blockNumber: state.asOfBlock,
    pasted: true,
  })
}

export async function readBalances(
  owner: Address,
  token: Address,
): Promise<{ eth: bigint; weth: bigint; token: bigint }> {
  const [eth, weth, tok] = await Promise.all([
    publicClient.getBalance({ address: owner }),
    publicClient.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    publicClient.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
  ])
  return { eth, weth: weth as bigint, token: tok as bigint }
}

export function graduationPct(l: Pick<Launch, 'quoteReserve' | 'migrationQuoteThreshold'>): number {
  if (l.migrationQuoteThreshold === 0n) return 0
  const pct = Number((l.quoteReserve * 10000n) / l.migrationQuoteThreshold) / 100
  return Math.min(100, pct)
}

export function fmt(amount: bigint, decimals: number, maxFrac = 6): string {
  const s = formatUnits(amount, decimals)
  const [i, f = ''] = s.split('.')
  const intPart = i.replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  if (!f) return intPart
  const frac = f.slice(0, maxFrac).replace(/0+$/, '')
  if (frac) return `${intPart}.${frac}`
  if (amount === 0n) return `${intPart}.0`
  // Non-zero but below the display precision (e.g. a 2e-8 WETH sell
  // proceeds/fee): show 4 significant digits instead of a misleading 0.0.
  const firstSig = f.search(/[1-9]/)
  const sig = f.slice(0, firstSig + 4).replace(/0+$/, '')
  return `${intPart}.${sig}`
}

export function shortAddr(a?: string | null): string {
  if (!a) return '—'
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a
}

export function explorerAddress(a: string): string {
  return `${EXPLORER}/address/${a}`
}
export function explorerTx(hash: string): string {
  return `${EXPLORER}/tx/${hash}`
}

export interface Holding {
  launch: Launch
  balance: bigint
  /** WETH received if the whole balance were sold now (SDK quote), null if unreadable.
   *  On a partial sell this is only the value of the consumed portion —
   *  see sellAmountLeft. */
  sellValueWeth: bigint | null
  /** Balance the curve cannot absorb at the current reserve (quote
   *  amountLeft > 0): that remainder has no curve sell value right now
   *  and a whole-balance sell is blocked as "partial" in the trade path.
   *  Null when there is no live sell quote. */
  sellAmountLeft: bigint | null
}

export interface Portfolio {
  /** Address these balances belong to — the UI must never render them
   *  under a different (newly connected/previewed) address. */
  owner: Address
  eth: bigint
  weth: bigint
  holdings: Holding[]
  /** Sum of sell-quote values of holdings (estimate, before slippage).
   *  Holdings without a live sell quote contribute 0 — see UI note. */
  holdingsValueWeth: bigint
  /** Token balance reads that failed: those holdings (if any) are
   *  missing above, so holdings/total may be understated. Never
   *  silently treat a failed read as a zero balance. */
  unreadableBalances: number
}

/** Wallet portfolio across the discovered launches: ETH, WETH, token
 *  holdings with live sell-quote values. All on-chain reads. */
export async function readPortfolio(owner: Address, launches: Launch[]): Promise<Portfolio> {
  // One row per curve even if discovery/deep-link ever duplicates one —
  // a duplicated launch would double-count the same token balance.
  const unique = [...new Map(launches.map((l) => [l.curve.toLowerCase(), l])).values()]
  const [eth, weth, ...balances] = await Promise.all([
    publicClient.getBalance({ address: owner }),
    publicClient.readContract({ address: WETH, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    ...unique.map((l) =>
      publicClient
        .readContract({ address: l.token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] })
        .catch(() => null),
    ),
  ])
  const unreadableBalances = balances.filter((b) => b === null).length
  const held = unique
    .map((launch, i) => ({ launch, balance: balances[i] as bigint | null }))
    .filter((h): h is { launch: Launch; balance: bigint } => h.balance !== null && h.balance > 0n)
  const holdings: Holding[] = await Promise.all(
    held.map(async (h) => {
      let sellValueWeth: bigint | null = null
      let sellAmountLeft: bigint | null = null
      if (h.launch.statusCode === 1) {
        try {
          const q = await curveClient(h.launch.curve).quoteExactInput(h.balance, true)
          sellValueWeth = q.amountOut
          sellAmountLeft = q.amountLeft
        } catch {
          sellValueWeth = null
          sellAmountLeft = null
        }
      }
      return { ...h, sellValueWeth, sellAmountLeft }
    }),
  )
  holdings.sort((a, b) => {
    const av = a.sellValueWeth ?? 0n
    const bv = b.sellValueWeth ?? 0n
    return bv > av ? 1 : bv < av ? -1 : 0
  })
  return {
    owner,
    eth,
    weth: weth as bigint,
    holdings,
    holdingsValueWeth: holdings.reduce((sum, h) => sum + (h.sellValueWeth ?? 0n), 0n),
    unreadableBalances,
  }
}

export interface SwapHistoryItem {
  hash: Hex
  /** Log index within the tx: one tx can contain several curve swaps,
   *  so hash alone is not a unique row key. */
  logIndex: number | null
  blockNumber: bigint
  launch: Launch
  side: 'buy' | 'sell'
  amountIn: bigint
  amountOut: bigint
  fee: bigint
  amountLeft: bigint
}

const swapEvent = ammoraLaunchPoolV4Abi.find(
  (x) => x.type === 'event' && x.name === 'Swap',
) as Extract<(typeof ammoraLaunchPoolV4Abi)[number], { type: 'event' }>

/** The wallet's curve swaps (Swap events where trader = wallet) across the
 *  discovered curves, scanning backwards from head. Native-router swaps
 *  (trader = router) are not in this list; the UI labels the scope. */
export async function readSwapHistory(
  owner: Address,
  launches: Launch[],
  maxBlocks = 200_000n,
): Promise<{ items: SwapHistoryItem[]; scannedToBlock: bigint; failedChunks: number; totalChunks: number }> {
  const unique = [...new Map(launches.map((l) => [l.curve.toLowerCase(), l])).values()]
  if (unique.length === 0) return { items: [], scannedToBlock: 0n, failedChunks: 0, totalChunks: 0 }
  const byCurve = new Map(unique.map((l) => [l.curve.toLowerCase(), l]))
  const head = await publicClient.getBlockNumber()
  const floor = head > maxBlocks ? head - maxBlocks : 0n
  const items: SwapHistoryItem[] = []
  let failedChunks = 0
  let totalChunks = 0
  // Parallel waves of 10 chunks (100k blocks) instead of sequential.
  let waveTop = head
  while (waveTop > floor) {
    const ranges: { from: bigint; to: bigint }[] = []
    let to = waveTop
    for (let i = 0; i < 10 && to > floor; i++) {
      const from = to - 9999n > floor ? to - 9999n : floor
      ranges.push({ from, to })
      if (from === floor) break
      to = from - 1n
    }
    totalChunks += ranges.length
    const results = await Promise.all(
      ranges.map((r) =>
        publicClient.getLogs({
          address: unique.map((l) => l.curve),
          event: swapEvent,
          args: { trader: owner },
          fromBlock: r.from,
          toBlock: r.to,
        }).catch(() => null),
      ),
    )
    for (const logs of results) {
      // A failed chunk is unknown history, not empty history: count it
      // so the UI never claims a complete scan / "no swaps found".
      if (logs === null) { failedChunks++; continue }
      for (const log of logs) {
        const launch = byCurve.get(log.address.toLowerCase())
        if (!launch || !log.transactionHash) continue
        const a = log.args as {
          baseForQuote: boolean
          amountIn: bigint
          amountOut: bigint
          fee: bigint
          amountLeft: bigint
        }
        items.push({
          hash: log.transactionHash,
          logIndex: log.logIndex ?? null,
          blockNumber: log.blockNumber ?? 0n,
          launch,
          side: a.baseForQuote ? 'sell' : 'buy',
          amountIn: a.amountIn,
          amountOut: a.amountOut,
          fee: a.fee,
          amountLeft: a.amountLeft,
        })
      }
    }
    const lowest = ranges[ranges.length - 1].from
    if (lowest === floor) break
    waveTop = lowest - 1n
  }
  items.sort(
    (a, b) =>
      Number(b.blockNumber - a.blockNumber) || (b.logIndex ?? 0) - (a.logIndex ?? 0),
  )
  return { items, scannedToBlock: floor, failedChunks, totalChunks }
}

export const wethAbi = [
  { type: 'function', name: 'deposit', stateMutability: 'payable', inputs: [], outputs: [] },
  {
    type: 'function',
    name: 'withdraw',
    stateMutability: 'nonpayable',
    inputs: [{ name: 'wad', type: 'uint256' }],
    outputs: [],
  },
] as const

/** Wrap ETH -> WETH 1:1 on the canonical WETH contract (user signs). */
export function planWrap(amount: bigint): { to: Address; data: Hex; value: bigint } {
  return { to: WETH, data: encodeFunctionData({ abi: wethAbi, functionName: 'deposit' }), value: amount }
}

/** Unwrap WETH -> ETH 1:1 on the canonical WETH contract (user signs). */
export function planUnwrap(amount: bigint): { to: Address; data: Hex; value: bigint } {
  return {
    to: WETH,
    data: encodeFunctionData({ abi: wethAbi, functionName: 'withdraw', args: [amount] }),
    value: 0n,
  }
}

export interface CurveActivityItem {
  hash: Hex
  /** Log index within the tx: one tx can contain several curve swaps,
   *  so hash alone is not a unique row key or sort tie-break. */
  logIndex: number | null
  blockNumber: bigint
  trader: Address
  side: 'buy' | 'sell'
  amountIn: bigint
  amountOut: bigint
  /** Unfilled remainder returned to the trader on a partial fill:
   *  consumed input is amountIn - amountLeft, not amountIn. */
  amountLeft: bigint
}

/** Recent swaps by anyone on one curve (Swap events, ~100k blocks back).
 *  A failed chunk is unknown activity, not empty activity: it is counted
 *  so the UI never claims "no swaps yet" off a scan that never landed
 *  (same rule as readSwapHistory). Throws only if every chunk failed. */
export async function readCurveActivity(
  launch: Launch,
  maxBlocks = 100_000n,
): Promise<{ items: CurveActivityItem[]; failedChunks: number; totalChunks: number }> {
  const head = await publicClient.getBlockNumber()
  const floor = head > maxBlocks ? head - maxBlocks : 0n
  const ranges: { from: bigint; to: bigint }[] = []
  let to = head
  while (to > floor) {
    const from = to - 9999n > floor ? to - 9999n : floor
    ranges.push({ from, to })
    if (from === floor) break
    to = from - 1n
  }
  const results = await Promise.all(
    ranges.map((r) =>
      publicClient.getLogs({ address: launch.curve, event: swapEvent, fromBlock: r.from, toBlock: r.to }).catch(() => null),
    ),
  )
  const items: CurveActivityItem[] = []
  let failedChunks = 0
  for (const logs of results) {
    if (logs === null) { failedChunks++; continue }
    for (const log of logs) {
      if (!log.transactionHash) continue
      const a = log.args as { trader: Address; baseForQuote: boolean; amountIn: bigint; amountOut: bigint; amountLeft: bigint }
      items.push({
        hash: log.transactionHash,
        logIndex: log.logIndex ?? null,
        blockNumber: log.blockNumber ?? 0n,
        trader: a.trader,
        side: a.baseForQuote ? 'sell' : 'buy',
        amountIn: a.amountIn,
        amountOut: a.amountOut,
        amountLeft: a.amountLeft ?? 0n,
      })
    }
  }
  if (failedChunks === ranges.length) throw new Error('Activity log scan failed on every chunk.')
  items.sort(
    (a, b) =>
      Number(b.blockNumber - a.blockNumber) || (b.logIndex ?? 0) - (a.logIndex ?? 0),
  )
  return { items: items.slice(0, 20), failedChunks, totalChunks: ranges.length }
}
