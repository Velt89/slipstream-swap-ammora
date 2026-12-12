/**
 * Slipstream live check — READ-ONLY. No wallet, no signing, no sending.
 * Proves: discovery (Data API primary, log-scan fallback), on-chain
 * enrichment, SDK curve-client quote + fill classification, native route
 * resolution, and swap planning (calldata + approval requirement) for a
 * dummy recipient.
 *
 * Run: npm run live-check
 */
import { createPublicClient, defineChain, http, erc20Abi, formatUnits, parseUnits } from 'viem'
import {
  giwaSepoliaAutoRouteDeployment,
  ammoraLaunchFactoryV4Abi,
  ammoraLaunchPoolV4Abi,
  AmmoraDataApiClient,
  AmmoraV4LaunchCurveClient,
  classifyAmmoraV4ExactInputFill,
  resolveNativeSourceRoute,
  planNativeCurveSwap,
} from '@ammora-protocol/sdk'

const deployment = giwaSepoliaAutoRouteDeployment
const FACTORY = deployment.contracts.launch.factory
const FEE_POLICY = deployment.contracts.launch.feePolicy
const WETH = deployment.contracts.tokens.wrappedNative
const BUILDER = '0xe1fdf2daebbdb262c8269de28f8e55d20077e466' // public, read-only plan caller
const DUMMY = '0x000000000000000000000000000000000000dEaD'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
/** Retry on RPC rate-limit / timeout with backoff (read-only calls only). */
async function withRetry(label, fn, attempts = 5) {
  for (let i = 1; ; i++) {
    try {
      return await fn()
    } catch (e) {
      const msg = e?.message ?? String(e)
      if (i >= attempts || !/rate limit|timed out|timeout|429/i.test(msg)) throw e
      console.log(`${label}: attempt ${i} hit "${msg.split('\n')[0].slice(0, 80)}" — backing off ${i * 15}s`)
      await sleep(i * 15_000)
    }
  }
}

const chain = defineChain({
  id: deployment.chain.id,
  name: deployment.chain.name,
  nativeCurrency: deployment.chain.nativeCurrency,
  rpcUrls: { default: { http: [deployment.chain.rpcUrls[0]] } },
})
const client = createPublicClient({
  chain,
  transport: http(deployment.chain.rpcUrls[0], { batch: true, timeout: 60_000, retryCount: 2 }),
})

const head = await client.getBlockNumber()
console.log(`head block: ${head}`)
console.log(`factory (SDK deployment): ${FACTORY}`)
console.log(`WETH (SDK deployment): ${WETH}`)

// --- Discovery: Data API primary (7s abort) ---
let candidates = []
let source = 'data-api'
const t0 = Date.now()
try {
  const data = new AmmoraDataApiClient('https://ammora-giwa-sepolia-data.fly.dev')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 7000)
  const items = []
  let cursor
  for (let page = 0; page < 4 && items.length < 48; page++) {
    const res = await data.getLaunches({ chainId: 91342n, cursor, signal: controller.signal })
    items.push(...res.items)
    if (!res.nextCursor) break
    cursor = res.nextCursor
  }
  clearTimeout(timer)
  candidates = items
    .filter((i) => i.protocolVersion === 4 && !i.blacklisted)
    .sort((a, b) => Number(BigInt(b.createdBlock) - BigInt(a.createdBlock)))
    .slice(0, 24)
    .map((i) => ({
      token: i.address,
      curve: i.curveAddress,
      creator: i.creatorAddress,
      configId: BigInt(i.configId),
      blockNumber: BigInt(i.createdBlock),
    }))
  console.log(`Data API: ${items.length} items in ${Date.now() - t0}ms, ${candidates.length} V4 candidates`)
  if (candidates.length === 0) throw new Error('no V4 candidates')
} catch (e) {
  console.log(`Data API failed after ${Date.now() - t0}ms: ${e.message} — falling back to log scan`)
  source = 'log-scan'
  const event = ammoraLaunchFactoryV4Abi.find((x) => x.type === 'event' && x.name === 'LaunchCreated')
  const logs = []
  let to = head
  let chunks = 0
  const startBlock = BigInt(deployment.startBlock)
  while (chunks < 120 && to > startBlock && logs.length < 24) {
    const from = to - 9999n > startBlock ? to - 9999n : startBlock
    const batch = await client.getLogs({ address: FACTORY, event, fromBlock: from, toBlock: to })
    logs.unshift(...batch)
    chunks++
    if (from === startBlock) break
    to = from - 1n
  }
  candidates = logs.slice(-24).reverse().map((l) => ({ ...l.args, blockNumber: l.blockNumber }))
  console.log(`Log scan: ${chunks} chunks, ${candidates.length} launches`)
}
console.log(`discovery source that worked: ${source}`)

// --- On-chain enrichment (never trust API values) ---
const launches = []
for (let i = 0; i < candidates.length; i += 6) {
  const batch = await Promise.allSettled(
    candidates.slice(i, i + 6).map(async (a) => {
      const [name, symbol, decimals, quoteReserve, migQ, feeBps, status] = await Promise.all([
        client.readContract({ address: a.token, abi: erc20Abi, functionName: 'name' }).catch(() => 'Unknown'),
        client.readContract({ address: a.token, abi: erc20Abi, functionName: 'symbol' }).catch(() => '???'),
        client.readContract({ address: a.token, abi: erc20Abi, functionName: 'decimals' }),
        client.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'quoteReserve' }),
        client.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'migrationQuoteThreshold' }),
        client.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'currentFeeBps' }),
        client.readContract({ address: a.curve, abi: ammoraLaunchPoolV4Abi, functionName: 'status' }),
      ])
      const pct = migQ === 0n ? 0 : Math.min(100, Number((quoteReserve * 10000n) / migQ) / 100)
      return { ...a, name, symbol, decimals: Number(decimals), quoteReserve, migQ, feeBps: Number(feeBps), status: Number(status), pct }
    }),
  )
  for (const r of batch) if (r.status === 'fulfilled') launches.push(r.value)
}
launches.sort((a, b) => b.pct - a.pct)
console.log(`enriched on-chain: ${launches.length} launches`)
for (const l of launches.slice(0, 8)) {
  console.log(
    `  ${l.name} (${l.symbol}) status=${l.status} config=#${l.configId} fee=${l.feeBps}bps graduation=${l.pct.toFixed(2)}% reserve=${formatUnits(l.quoteReserve, 18)} WETH curve=${l.curve}`,
  )
}
const trading = launches.filter((l) => l.status === 1)
const ready = launches.filter((l) => l.status === 2)
const near = trading.filter((l) => l.pct >= 80)
console.log(`trading=${trading.length} readyToMigrate=${ready.length} nearBoundary(>=80%)=${near.length}`)
if (trading.length === 0) throw new Error('no Trading curve found to quote')

// --- Quote + classify via SDK curve client (closest-to-graduation trading curve) ---
const target = trading[0]
const curveClient = new AmmoraV4LaunchCurveClient(client, target.curve, {
  launchFactory: FACTORY,
  feePolicy: FEE_POLICY,
})
const state = await withRetry('getState', () => curveClient.getState())
console.log(`\ntarget: ${target.name} (${target.symbol}) curve=${target.curve}`)
console.log(`state via SDK client: status=${state.status} feeBps=${state.currentFeeBps} quoteReserve=${formatUnits(state.quoteReserve, 18)} WETH threshold=${formatUnits(state.migrationQuoteThreshold, 18)} WETH asOfBlock=${state.asOfBlock}`)

const amountIn = parseUnits('0.01', 18)
const quote = await withRetry('quoteExactInput', () => curveClient.quoteExactInput(amountIn, false))
const fill = classifyAmmoraV4ExactInputFill(quote, false)
console.log(`quote buy 0.01 WETH -> ${formatUnits(quote.amountOut, target.decimals)} ${target.symbol}, fee=${formatUnits(quote.fee, 18)} WETH, amountLeft=${formatUnits(quote.amountLeft, 18)}, asOfBlock=${quote.asOfBlock}`)
console.log(`fill classification: kind=${fill.kind} allowPartialFill=${fill.allowPartialFill} consumed=${formatUnits(fill.consumedAmountIn, 18)} refundable=${formatUnits(fill.refundableAmountIn, 18)}`)

// --- Native route resolution ---
const found = await withRetry('resolveNativeSourceRoute', () => resolveNativeSourceRoute(client, { sourceFactory: FACTORY, curve: target.curve }, head))
if (found.route) {
  console.log(`native route: YES router=${found.route.router.address} id=${found.route.id} baseToken=${found.baseToken}`)
  const nativePlan = await withRetry('planNativeCurveSwap', () => planNativeCurveSwap(client, curveClient, {
    route: found.route,
    sourceFactory: FACTORY,
    curve: target.curve,
    baseToken: found.baseToken,
    side: 'buy',
    amount: amountIn,
    slippageBps: 100,
    allowPartialFill: fill.allowPartialFill,
    caller: BUILDER,
    recipient: BUILDER,
    deadline: BigInt(Math.floor(Date.now() / 1000) + 1200),
    nativeGasReserve: 200_000_000_000_000n,
  }))
  console.log(`native plan (not sent): to=${nativePlan.transaction.to} value=${formatUnits(nativePlan.transaction.value, 18)} ETH data=${nativePlan.transaction.data.slice(0, 18)}… approvals=${nativePlan.approvals.length} minOut=${formatUnits(nativePlan.quote.minimumAmountOut, target.decimals)} ${target.symbol}`)
} else {
  console.log(`native route: NO — ${found.reason}`)
}

// --- WETH-direct plan for dummy recipient (not sent) ---
const plan = await withRetry('planSwapExactInput', () => curveClient.planSwapExactInput({
  includedAmountIn: amountIn,
  baseForQuote: false,
  allowPartialFill: fill.allowPartialFill,
  slippageBps: 100,
  recipient: DUMMY,
  deadline: BigInt(Math.floor(Date.now() / 1000) + 1200),
}))
console.log(`WETH-direct plan (not sent): to=${plan.transaction.to} data=${plan.transaction.data.slice(0, 18)}… (${(plan.transaction.data.length - 2) / 2} bytes)`)
console.log(`approvalRequirement: token=${plan.approvalRequirement.token} spender=${plan.approvalRequirement.spender} amount=${formatUnits(plan.approvalRequirement.amount, 18)} resetToZero=${plan.approvalRequirement.resetToZero ?? false}`)
console.log(`plan quote: out=${formatUnits(plan.quote.amountOut, target.decimals)} ${target.symbol} minOut=${formatUnits(plan.quote.minimumAmountOut, target.decimals)}`)
console.log('\nLIVE CHECK OK — nothing was signed or sent.')
