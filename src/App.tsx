import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { formatUnits, isAddress, parseUnits, type Address, type Hex } from 'viem'
import {
  classifyAmmoraV4ExactInputFill,
  decodeNativeSourceSwapReceipt,
  parseAmmoraV4SwapReceipt,
  planERC20Approvals,
  planNativeCurveSwap,
  resolveNativeSourceRoute,
  type AmmoraV4ExactInputFill,
  type AmmoraV4ExactInputQuote,
  type NativeSourceRoute,
} from '@ammora-protocol/sdk'
import {
  BUILDER_WALLET,
  CHAIN_ID,
  CHAIN_NAME,
  FACTORY,
  SDK_VERSION,
  WETH,
  curveClient,
  discoverLaunches,
  explorerAddress,
  explorerTx,
  fmt,
  graduationPct,
  loadCurveByAddress,
  publicClient,
  readBalances,
  readPortfolio,
  readSwapHistory,
  planWrap,
  planUnwrap,
  readCurveActivity,
  type CurveActivityItem,
  type Portfolio,
  type SwapHistoryItem,
  safetyFlags,
  shortAddr,
  statusExplanation,
  statusLabel,
  type Launch,
} from './lib/ammora'
import { connectWallet, friendlyError, simulateAndSend, waitForSuccess, type PreparedTx } from './lib/wallet'

type Side = 'buy' | 'sell'
type PayAsset = 'ETH' | 'WETH'
type SortMode = 'graduation' | 'newest' | 'reserve'
type View = 'trade' | 'radar' | 'wallet' | 'details' | 'learn'
type ExecStep =
  | 'idle' | 'planning' | 'approving' | 'waiting-approval' | 'replanning'
  | 'simulating' | 'awaiting-signature' | 'confirming' | 'done' | 'error'

interface QuoteState {
  quote: AmmoraV4ExactInputQuote
  fill: AmmoraV4ExactInputFill
  /** Small-trade quote used as a spot-price estimate (labelled as estimate). */
  spotQuote: AmmoraV4ExactInputQuote | null
  /** Curve state read alongside the quote. The discovery snapshot in
   *  `selected` can be minutes old (reserves move with every trade, the
   *  fee follows an anti-sniper schedule), so fee/reserve/graduation
   *  numbers shown next to a live quote must come from here, not from
   *  discovery. Null if the state read failed — display falls back. */
  curveState: {
    statusCode: number
    feeBps: number
    quoteReserve: bigint
    baseReserve: bigint
    migrationQuoteThreshold: bigint
  } | null
  amountIn: bigint
  side: Side
  curve: string
}

interface ExecResult {
  hash: Hex
  summary: string
  detail?: string
}

const DEADLINE_SECONDS = 1200
const NATIVE_GAS_RESERVE = 200_000_000_000_000n // 0.0002 ETH kept for gas on native buys
const MAX_ETH_GAS_RESERVE = 1_000_000_000_000_000n // 0.001 ETH kept back on MAX

function fmtPrice(p: number): string {
  if (!isFinite(p) || p === 0) return '—'
  if (p >= 0.001) return p.toPrecision(4)
  return p.toExponential(3)
}

export default function App() {
  const [launches, setLaunches] = useState<Launch[]>([])
  const [loadState, setLoadState] = useState<'loading' | 'live' | 'error'>('loading')
  const [loadNote, setLoadNote] = useState('Scanning LaunchCreated logs from the Ammora V4 factory…')
  const [selectedCurve, setSelectedCurve] = useState<string>('')
  const [search, setSearch] = useState('')
  const [sortMode, setSortMode] = useState<SortMode>('graduation')
  const [paste, setPaste] = useState('')
  const [pasteErr, setPasteErr] = useState('')
  const [view, setView] = useState<View>('trade')
  const [portfolio, setPortfolio] = useState<Portfolio | null>(null)
  const [history, setHistory] = useState<SwapHistoryItem[]>([])
  const [historyFloor, setHistoryFloor] = useState<bigint>(0n)
  const [historyState, setHistoryState] = useState<'idle' | 'loading' | 'live' | 'error'>('idle')
  const [historyFor, setHistoryFor] = useState('')
  const [historyFailedChunks, setHistoryFailedChunks] = useState(0)
  const pfSeq = useRef(0)
  const [pfState, setPfState] = useState<'idle' | 'loading' | 'live' | 'error'>('idle')
  const [pfNote, setPfNote] = useState('')
  const [previewBuilder, setPreviewBuilder] = useState(false)
  const [wrapAmount, setWrapAmount] = useState('0.01')
  const [wrapBusy, setWrapBusy] = useState(false)
  const [activity, setActivity] = useState<CurveActivityItem[]>([])
  const [activityState, setActivityState] = useState<'idle' | 'loading' | 'live' | 'error'>('idle')
  const [activityFailedChunks, setActivityFailedChunks] = useState(0)
  // Bumped on every successful discovery refresh (incl. the post-swap
  // reload) so Recent activity re-scans even when the selected curve
  // did not change — otherwise your own confirmed swap never appears
  // until you switch curves away and back.
  const [activityNonce, setActivityNonce] = useState(0)
  const [watchlist, setWatchlist] = useState<string[]>(() => {
    // Validate shape, not just parseability: a non-array (or checksummed
    // / duplicate / non-address entries) would crash .includes/.filter,
    // inflate the count, or never match the lowercase filter.
    try {
      const raw: unknown = JSON.parse(localStorage.getItem('slipstream-watchlist') ?? '[]')
      if (!Array.isArray(raw)) return []
      return [...new Set(raw.filter((c): c is string => typeof c === 'string' && isAddress(c)).map((c) => c.toLowerCase()))]
    } catch { return [] }
  })
  const [watchOnly, setWatchOnly] = useState(false)
  const [localSwaps, setLocalSwaps] = useState<{ hash: string; summary: string; at: number }[]>(() => {
    try {
      const raw: unknown = JSON.parse(localStorage.getItem('slipstream-swaps') ?? '[]')
      if (!Array.isArray(raw)) return []
      return raw.filter(
        (r): r is { hash: string; summary: string; at: number } =>
          !!r && typeof r === 'object' &&
          typeof (r as { hash?: unknown }).hash === 'string' &&
          typeof (r as { summary?: unknown }).summary === 'string' &&
          typeof (r as { at?: unknown }).at === 'number',
      )
    } catch { return [] }
  })

  const [wallet, setWallet] = useState<Address | ''>('')
  // Balances carry the owner + token they were read for: MAX and the
  // balance notes must never use a previous wallet's or token's numbers
  // after a switch, before the fresh read lands.
  const [balances, setBalances] = useState<{
    owner: Address; tokenAddress: Address; eth: bigint; weth: bigint; token: bigint
  } | null>(null)
  const balSeq = useRef(0)
  // Current wallet for async completions (a wrap finishing after an
  // account switch must not reload the old account's portfolio).
  const walletRef = useRef<Address | ''>('')
  walletRef.current = wallet

  const [side, setSide] = useState<Side>('buy')
  const [payAsset, setPayAsset] = useState<PayAsset>('ETH')
  const [amount, setAmount] = useState('0.01')
  const [slippage, setSlippage] = useState('1')

  const [quoteState, setQuoteState] = useState<QuoteState | null>(null)
  const [quoteErr, setQuoteErr] = useState('')
  const [quoting, setQuoting] = useState(false)
  const [route, setRoute] = useState<NativeSourceRoute | 'loading' | null>(null)
  const [canonicalPool, setCanonicalPool] = useState<string>('')

  const [execStep, setExecStep] = useState<ExecStep>('idle')
  const [execLog, setExecLog] = useState<string[]>([])
  const [execResult, setExecResult] = useState<ExecResult | null>(null)
  const [toast, setToast] = useState('')
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [watchBusy, setWatchBusy] = useState('')
  const quoteSeq = useRef(0)

  // Clear the previous timer: a stale timer used to cut a newer toast
  // short. Messages carrying a link to copy by hand stay up longer.
  const showToast = (m: string, ms = 6000) => {
    setToast(m)
    if (toastTimer.current) clearTimeout(toastTimer.current)
    toastTimer.current = setTimeout(() => setToast(''), ms)
  }
  const log = (m: string) => setExecLog((prev) => [...prev, m])

  const selected = useMemo(
    () => launches.find((l) => l.curve.toLowerCase() === selectedCurve.toLowerCase()),
    [launches, selectedCurve],
  )
  // Current selection for load(): a Refresh (or the post-swap reload)
  // must not jump to a different curve just because the ranking moved
  // or re-reading the selected curve hit a transient RPC failure.
  const selectedLaunchRef = useRef<Launch | undefined>(undefined)
  selectedLaunchRef.current = selected
  const trading = selected?.statusCode === 1
  const activeBalances =
    balances && wallet && selected &&
    balances.owner.toLowerCase() === wallet.toLowerCase() &&
    balances.tokenAddress.toLowerCase() === selected.token.toLowerCase()
      ? balances
      : null
  const nativeAvailable = !!route && route !== 'loading' && !!route.route
  const effectivePayAsset: PayAsset = nativeAvailable ? payAsset : 'WETH'
  const inDecimals = side === 'buy' ? 18 : (selected?.decimals ?? 18)
  const outDecimals = side === 'buy' ? (selected?.decimals ?? 18) : 18
  const inSymbol = side === 'buy' ? effectivePayAsset : (selected?.symbol ?? 'TOKEN')
  const outSymbol = side === 'buy' ? (selected?.symbol ?? 'TOKEN') : effectivePayAsset
  const slippageBps = useMemo(() => {
    // Number('') is 0, so an emptied field must be excluded explicitly —
    // otherwise clearing the box to retype silently set 0% tolerance
    // (min-out = full quote) instead of the documented 1% fallback.
    const t = slippage.trim()
    const n = Number(t)
    return t !== '' && isFinite(n) && n >= 0 && n <= 20 ? Math.round(n * 100) : 100
  }, [slippage])
  const slippageValid = slippage.trim() !== '' && isFinite(Number(slippage)) && Number(slippage) >= 0 && Number(slippage) <= 20
  // Label the tolerance actually used (bps), not the raw typed text: an
  // invalid/out-of-range entry falls back to 1%, and 0.001% rounds to 0 bps.
  const slippagePctLabel = String(slippageBps / 100)
  // A quote is only usable while it still matches the current curve, side
  // and amount. Editing the amount or flipping side must not leave the old
  // quote displayed (with new symbols) or sendable at the old amount.
  const parsedAmountIn = useMemo(() => {
    try { return parseUnits(amount.trim() || '0', inDecimals) } catch { return null }
  }, [amount, inDecimals])
  // Why the amount cannot be quoted, in plain words. Without this a
  // negative, zero or sub-unit amount silently cleared the quote and
  // the box just said "Enter an amount", and excess precision was
  // truncated by parseUnits so the quote quietly covered less than typed.
  const amountError = useMemo(() => {
    if (!selected || !trading) return ''
    const t = amount.trim()
    if (t === '') return ''
    let v: bigint
    try {
      v = parseUnits(t, inDecimals)
    } catch {
      return 'Enter a plain decimal amount — digits and one dot, no commas or exponent.'
    }
    if (v < 0n) return 'Amount must be above zero.'
    const frac = t.split('.')[1] ?? ''
    if (frac.length > inDecimals && /[1-9]/.test(frac.slice(inDecimals))) {
      return `Too precise for ${inSymbol} (${inDecimals} decimals) — the extra digits would be truncated, so no quote is shown.`
    }
    if (v === 0n) return 'Amount must be above zero.'
    return ''
  }, [amount, inDecimals, inSymbol, selected, trading])
  // parseUnits accepts negatives and truncates sub-wei dust to 0, so
  // validity is "parses AND above zero", not just "parses". It also
  // rejects surrounding whitespace (a pasted amount failed silently)
  // and truncates excess precision, so "1.0000000000000000001" would
  // quietly wrap exactly 1 — trim, and name the problem instead.
  const wrapParsed = useMemo((): { value: bigint | null; error: string } => {
    const t = wrapAmount.trim()
    if (t === '') return { value: null, error: '' }
    let v: bigint
    try {
      v = parseUnits(t, 18)
    } catch {
      return { value: null, error: 'Enter a plain decimal amount — digits and one dot, no commas or exponent.' }
    }
    if (v < 0n) return { value: null, error: 'Enter an amount above zero.' }
    const frac = t.split('.')[1] ?? ''
    if (frac.length > 18 && /[1-9]/.test(frac.slice(18))) {
      return { value: null, error: 'Too precise for ETH/WETH (18 decimals) — the extra digits would be truncated, so nothing is wrapped.' }
    }
    if (v === 0n) return { value: null, error: 'Enter an amount above zero (up to 18 decimal places).' }
    return { value: v, error: '' }
  }, [wrapAmount])
  const parsedWrapAmount = wrapParsed.value
  const wrapAmountError = wrapParsed.error
  const activeQuote =
    quoteState &&
    !amountError &&
    selected &&
    quoteState.curve.toLowerCase() === selected.curve.toLowerCase() &&
    quoteState.side === side &&
    parsedAmountIn !== null &&
    quoteState.amountIn === parsedAmountIn
      ? quoteState
      : null
  const minOut = activeQuote
    ? (activeQuote.quote.amountOut * BigInt(10000 - slippageBps)) / 10000n
    : 0n

  const sortedLaunches = useMemo(() => {
    const q = search.trim().toLowerCase()
    const filtered = launches.filter(
      (l) =>
        !q ||
        l.name.toLowerCase().includes(q) ||
        l.symbol.toLowerCase().includes(q) ||
        l.curve.toLowerCase().includes(q) ||
        l.token.toLowerCase().includes(q),
    ).filter((l) => !watchOnly || watchlist.includes(l.curve.toLowerCase()))
    const arr = [...filtered]
    if (sortMode === 'graduation') arr.sort((a, b) => graduationPct(b) - graduationPct(a))
    if (sortMode === 'newest') arr.sort((a, b) => Number(b.blockNumber - a.blockNumber))
    if (sortMode === 'reserve') arr.sort((a, b) => (b.quoteReserve > a.quoteReserve ? 1 : -1))
    return arr
  }, [launches, search, sortMode, watchOnly, watchlist])

  const selectCurve = useCallback((curve: string) => {
    quoteSeq.current++
    setSelectedCurve(curve)
    setView('trade')
    setQuoteState(null)
    setQuoteErr('')
    setExecResult(null)
    setExecLog([])
    setExecStep('idle')
    const url = new URL(window.location.href)
    url.searchParams.set('curve', curve)
    window.history.replaceState(null, '', url.toString())
  }, [])

  const load = useCallback(async (attempt = 0) => {
    setLoadState('loading')
    try {
      const { launches: found, sourceNote } = await discoverLaunches(24, 160, (c, f) =>
        setLoadNote(
          c === 0
            ? 'Asking the Ammora Data API for launches (fast timeout, log-scan fallback)…'
            : `Log-scan fallback: ${c} chunks of 10k blocks, ${f} launches found…`,
        ),
      )
      if (found.length === 0) throw new Error('No launches found via Data API or log scan.')
      setLaunches(found)
      try {
        localStorage.setItem('slipstream-launches', JSON.stringify(found, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))
      } catch { /* cache is display-only */ }
      setLoadState('live')
      setLoadNote(sourceNote)
      setActivityNonce((n) => n + 1)
      const deep = new URLSearchParams(window.location.search).get('curve')
      const keep = selectedLaunchRef.current
      if (deep && !isAddress(deep)) {
        showToast('That curve link is not a valid address — showing the radar instead.')
      }
      if (deep && isAddress(deep)) {
        const hit = found.find((l) => l.curve.toLowerCase() === deep.toLowerCase())
        if (hit) {
          setSelectedCurve(hit.curve)
          return
        }
        try {
          const extra = await loadCurveByAddress(deep)
          setLaunches((prev) => [extra, ...prev.filter((l) => l.curve.toLowerCase() !== extra.curve.toLowerCase())])
          setSelectedCurve(extra.curve)
          return
        } catch {
          // A transient RPC failure re-reading the curve you are already
          // on must not throw you to a different curve on Refresh: keep
          // the last known launch (quotes still re-read live). Only a
          // first-load deep link we have never read falls to the radar.
          if (keep && keep.curve.toLowerCase() === deep.toLowerCase()) {
            setLaunches((prev) => [keep, ...prev.filter((l) => l.curve.toLowerCase() !== keep.curve.toLowerCase())])
            setSelectedCurve(keep.curve)
            showToast('Refresh could not re-read this curve — keeping the last known data; quotes still re-read live.')
            return
          }
          showToast('Deep-link curve could not be read as an Ammora V4 curve — showing the radar instead.')
        }
      }
      // No (usable) deep link: preserve the current selection across a
      // Refresh / post-swap reload instead of jumping to whatever now
      // ranks closest to graduation.
      if (keep) {
        const hit = found.find((l) => l.curve.toLowerCase() === keep.curve.toLowerCase())
        if (hit) {
          setSelectedCurve(hit.curve)
          return
        }
        try {
          const extra = await loadCurveByAddress(keep.curve)
          setLaunches((prev) => [extra, ...prev.filter((l) => l.curve.toLowerCase() !== extra.curve.toLowerCase())])
          setSelectedCurve(extra.curve)
          return
        } catch {
          setLaunches((prev) => [keep, ...prev.filter((l) => l.curve.toLowerCase() !== keep.curve.toLowerCase())])
          setSelectedCurve(keep.curve)
          showToast('Refresh could not re-read this curve — keeping the last known data; quotes still re-read live.')
          return
        }
      }
      // Default: the trading curve closest to graduation (the radar's point).
      const best = [...found]
        .filter((l) => l.statusCode === 1)
        .sort((a, b) => graduationPct(b) - graduationPct(a))[0]
      setSelectedCurve((best ?? found[0]).curve)
    } catch (e) {
      // One automatic retry: mobile networks drop the first RPC call often
      // enough that a silent retry beats an error screen.
      if (attempt === 0) {
        setLoadNote('Network hiccup — retrying discovery…')
        await new Promise((r) => setTimeout(r, 3000))
        return load(1)
      }
      setLoadState('error')
      setLoadNote(`Live discovery failed: ${friendlyError(e)}`)
    }
  }, [])

  useEffect(() => {
    // Instant paint from the last successful discovery (labelled cached),
    // then refresh live in the background. Quotes/trades always re-read.
    try {
      const raw = localStorage.getItem('slipstream-launches')
      if (raw) {
        const cached = (JSON.parse(raw) as Record<string, string>[]).map((l) => ({
          ...l,
          configId: BigInt(l.configId),
          quoteReserve: BigInt(l.quoteReserve),
          baseReserve: BigInt(l.baseReserve),
          migrationQuoteThreshold: BigInt(l.migrationQuoteThreshold),
          migrationBaseThreshold: BigInt(l.migrationBaseThreshold),
          blockNumber: BigInt(l.blockNumber),
        })) as unknown as Launch[]
        if (cached.length > 0) {
          setLaunches(cached)
          const best = [...cached].filter((l) => l.statusCode === 1)
            .sort((a, b) => graduationPct(b) - graduationPct(a))[0]
          setSelectedCurve((best ?? cached[0]).curve)
          setLoadNote('Showing cached launches — refreshing live…')
        }
      }
    } catch { /* cache is display-only */ }
    void load()
  }, [load])

  const portfolioAddress = wallet || (previewBuilder ? BUILDER_WALLET : '')
  // Portfolio/history are only ever rendered for the address they were
  // read for: switching preview -> connected wallet (or a launches
  // refresh racing a slower earlier load) must not leave the previous
  // address's balances, wrap MAX amounts or swap rows on screen.
  const activePortfolio =
    portfolio && portfolioAddress && portfolio.owner.toLowerCase() === portfolioAddress.toLowerCase()
      ? portfolio
      : null
  const activeHistory =
    portfolioAddress && historyFor.toLowerCase() === portfolioAddress.toLowerCase() ? history : []
  // Wrap card balances/MAX: prefer the 15s-refreshed trade balances
  // (owner-gated, and updated by doWrap's sync poll) over the portfolio
  // snapshot, which only reloads on entering the Wallet tab — sitting
  // on the tab, MAX used to stay frozen at the entry-time balance, and
  // right after a wrap it offered the pre-wrap amount while the
  // portfolio reload was still in flight.
  const wrapBalances = wallet ? (activeBalances ?? activePortfolio) : activePortfolio
  const wrapMaxReady =
    !!wallet && !!wrapBalances && !wrapBusy && (!!activeBalances || pfState !== 'loading')
  const loadPortfolio = useCallback(async () => {
    if (!portfolioAddress || launches.length === 0) return
    const seq = ++pfSeq.current
    const address = portfolioAddress as Address
    setPfState('loading')
    setHistoryState('loading')
    setHistory([])
    setHistoryFloor(0n)
    setHistoryFailedChunks(0)
    setHistoryFor(address)
    // History scan starts independently: a failed balance read must not
    // also blank the swap history (it used to return early, leaving the
    // history section empty with no loading/error/empty state at all).
    readSwapHistory(address, launches)
      .then((hist) => {
        if (pfSeq.current !== seq) return
        setHistory(hist.items)
        setHistoryFloor(hist.scannedToBlock)
        setHistoryFailedChunks(hist.failedChunks)
        setHistoryState('live')
      })
      .catch(() => {
        // A failed scan is unknown history, not "no swaps found".
        if (pfSeq.current === seq) setHistoryState('error')
      })
    try {
      // Balances/holdings (fast multicall) — the slow history scan above
      // must never block the portfolio from showing.
      const pf = await readPortfolio(address, launches)
      if (pfSeq.current !== seq) return
      setPortfolio(pf)
      setPfState('live')
      setPfNote('')
    } catch (e) {
      if (pfSeq.current !== seq) return
      setPortfolio(null)
      setPfState('error')
      setPfNote(friendlyError(e))
    }
  }, [portfolioAddress, launches])

  useEffect(() => {
    if (view === 'wallet') void loadPortfolio()
  }, [view, loadPortfolio])

  useEffect(() => {
    if (!selected) return
    let cancelled = false
    // Clear the previous curve's rows first: they would otherwise render
    // under the new token's symbol/decimals while the scan runs (and
    // forever if the scan fails).
    setActivity([])
    setActivityFailedChunks(0)
    setActivityState('loading')
    readCurveActivity(selected)
      .then(({ items, failedChunks }) => {
        if (!cancelled) { setActivity(items); setActivityFailedChunks(failedChunks); setActivityState('live') }
      })
      .catch(() => { if (!cancelled) setActivityState('error') })
    return () => { cancelled = true }
    // activityNonce: re-scan on discovery refresh / post-swap reload
    // even when the curve itself is unchanged.
  }, [selected?.curve, activityNonce])

  const toggleWatch = (curve: string) => {
    setWatchlist((prev) => {
      const key = curve.toLowerCase()
      const next = prev.includes(key) ? prev.filter((c) => c !== key) : [...prev, key]
      try { localStorage.setItem('slipstream-watchlist', JSON.stringify(next)) } catch { /* display only */ }
      return next
    })
  }

  // Watched curves that aged out of the newest-24 discovery list are
  // still openable from the watchlist itself — the stored address is
  // enough; making the user paste it back in was a dead end.
  const missingWatched = watchlist.filter(
    (c) => !launches.some((l) => l.curve.toLowerCase() === c),
  )
  const openWatched = async (curve: string) => {
    setWatchBusy(curve)
    try {
      const extra = await loadCurveByAddress(curve)
      setLaunches((prev) => [extra, ...prev.filter((l) => l.curve.toLowerCase() !== extra.curve.toLowerCase())])
      selectCurve(extra.curve)
    } catch (e) {
      showToast(`Watched curve ${shortAddr(curve)} could not be read right now: ${friendlyError(e)}`, 12000)
    } finally {
      setWatchBusy('')
    }
  }

  // Native route resolution per selected curve (read on-chain, never assumed).
  useEffect(() => {
    if (!selected) return
    let cancelled = false
    setRoute('loading')
    setCanonicalPool('')
    ;(async () => {
      try {
        const head = await publicClient.getBlockNumber()
        const found = await resolveNativeSourceRoute(
          publicClient,
          { sourceFactory: FACTORY, curve: selected.curve },
          head,
        )
        if (!cancelled) setRoute(found)
      } catch (e) {
        if (!cancelled) setRoute({ route: null, reason: `Route check failed: ${friendlyError(e)}` })
      }
      try {
        const state = await curveClient(selected.curve).getState()
        if (!cancelled && state.canonicalPool && !/^0x0+$/.test(state.canonicalPool)) {
          setCanonicalPool(state.canonicalPool)
        }
        if (!cancelled) {
          setLaunches((prev) =>
            prev.map((l) =>
              l.curve === selected.curve
                ? {
                    ...l,
                    statusCode: state.status,
                    quoteReserve: state.quoteReserve,
                    baseReserve: state.baseReserve,
                    feeBps: state.currentFeeBps,
                    migrationQuoteThreshold: state.migrationQuoteThreshold,
                    migrationBaseThreshold: state.migrationBaseThreshold,
                  }
                : l,
            ),
          )
        }
      } catch {
        /* list reads already shown; state refresh is best-effort */
      }
    })()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedCurve])

  const refreshBalances = useCallback(async () => {
    if (!wallet || !selected || wrapBusy) return
    const seq = ++balSeq.current
    const owner = wallet
    const tokenAddress = selected.token
    try {
      const fresh = await readBalances(owner, tokenAddress)
      // A slower earlier read must not overwrite a newer wallet/token's.
      if (balSeq.current === seq) setBalances({ owner, tokenAddress, ...fresh })
    } catch {
      /* balances are display-only; the 15s interval retries */
    }
  }, [wallet, selected, wrapBusy])

  useEffect(() => {
    void refreshBalances()
    const t = setInterval(() => void refreshBalances(), 15_000)
    return () => clearInterval(t)
  }, [refreshBalances])

  // Debounced live quote via the SDK curve client.
  const fetchQuote = useCallback(async () => {
    if (!selected || !trading) { quoteSeq.current++; return }
    if (amountError) {
      // The amountError text itself is shown in the quote box; do not
      // also raise a generic quote error or keep a stale quote alive.
      quoteSeq.current++
      setQuoteErr('')
      setQuoteState(null)
      setQuoting(false)
      return
    }
    let amountIn: bigint
    try {
      amountIn = parseUnits(amount.trim() || '0', inDecimals)
    } catch {
      quoteSeq.current++
      setQuoteErr('Enter a valid amount.')
      setQuoteState(null)
      setQuoting(false)
      return
    }
    if (amountIn <= 0n) {
      quoteSeq.current++
      setQuoteState(null)
      setQuoteErr('')
      setQuoting(false)
      return
    }
    const seq = ++quoteSeq.current
    setQuoting(true)
    try {
      const client = curveClient(selected.curve)
      const baseForQuote = side === 'sell'
      // State alongside the quote (same head-ish moment): reserves and
      // the scheduled fee move between discovery and quoting, and the
      // slip/graduation math must not anchor on the stale snapshot.
      const [quote, state] = await Promise.all([
        client.quoteExactInput(amountIn, baseForQuote),
        client.getState().catch(() => null),
      ])
      const fill = classifyAmmoraV4ExactInputFill(quote, baseForQuote)
      // Spot estimate: a 1/1000-size trade on the same curve (labelled estimate).
      let spotQuote: AmmoraV4ExactInputQuote | null = null
      const small = amountIn / 1000n
      if (small > 0n) {
        spotQuote = await client.quoteExactInput(small, baseForQuote).catch(() => null)
      }
      if (seq !== quoteSeq.current) return
      setQuoteState({
        quote,
        fill,
        spotQuote,
        curveState: state
          ? {
              statusCode: state.status,
              feeBps: state.currentFeeBps,
              quoteReserve: state.quoteReserve,
              baseReserve: state.baseReserve,
              migrationQuoteThreshold: state.migrationQuoteThreshold,
            }
          : null,
        amountIn,
        side,
        curve: selected.curve,
      })
      setQuoteErr('')
    } catch (e) {
      if (seq !== quoteSeq.current) return
      setQuoteState(null)
      setQuoteErr(`Quote failed: ${friendlyError(e)}`)
    } finally {
      if (seq === quoteSeq.current) setQuoting(false)
    }
  }, [selected, trading, amount, amountError, inDecimals, side])

  useEffect(() => {
    const t = setTimeout(() => void fetchQuote(), 500)
    return () => clearTimeout(t)
  }, [fetchQuote])

  // A displayed quote must not age forever: without this the receive /
  // min-out / slip numbers could be minutes old while still looking
  // live and sendable (execution re-plans, but the decision to click
  // was made on the stale display). Re-quote every 15s while the tab
  // is visible and no execution is in flight.
  useEffect(() => {
    if (!trading || !['idle', 'done', 'error'].includes(execStep)) return
    const t = setInterval(() => {
      if (document.visibilityState === 'visible') void fetchQuote()
    }, 15_000)
    return () => clearInterval(t)
  }, [fetchQuote, trading, execStep])

  async function onConnect() {
    try {
      const a = await connectWallet()
      setWallet(a)
      showToast(
        a.toLowerCase() === BUILDER_WALLET.toLowerCase()
          ? `Builder wallet connected: ${shortAddr(a)}`
          : `Connected ${shortAddr(a)} on ${CHAIN_NAME}`,
      )
    } catch (e) {
      showToast(friendlyError(e))
    }
  }

  // Follow account switches/disconnects in the wallet itself: without
  // this the app kept showing (and sending from) the previously
  // connected account after the user switched in MetaMask — portfolio,
  // history and MAX amounts all belonged to the old address.
  useEffect(() => {
    const eth = window.ethereum
    if (!eth?.on) return
    const handler = (...args: unknown[]) => {
      const accounts = args[0] as string[] | undefined
      const next = accounts?.[0]
      setWallet((prev) => {
        // Only follow switches after an explicit connect — an unlock
        // event must not silently connect the app.
        if (!prev) return prev
        const nextAddr = next && isAddress(next) ? (next as Address) : ''
        if (prev.toLowerCase() === nextAddr.toLowerCase()) return prev
        if (nextAddr) showToast(`Wallet account switched to ${shortAddr(nextAddr)}`)
        else if (prev) showToast('Wallet disconnected.')
        return nextAddr
      })
    }
    eth.on('accountsChanged', handler)
    return () => eth.removeListener?.('accountsChanged', handler)
  }, [])

  async function onPasteCurve() {
    setPasteErr('')
    try {
      const extra = await loadCurveByAddress(paste.trim())
      setLaunches((prev) => [extra, ...prev.filter((l) => l.curve !== extra.curve)])
      selectCurve(extra.curve)
      setPaste('')
      showToast(`Loaded ${extra.name} (${extra.symbol}) — ${statusLabel(extra.statusCode)}`)
    } catch (e) {
      setPasteErr(`Not a readable Ammora V4 curve: ${friendlyError(e)}`)
    }
  }

  function onMax() {
    if (!activeBalances || !selected) return
    if (side === 'sell') {
      setAmount(formatUnits(activeBalances.token, selected.decimals))
    } else if (effectivePayAsset === 'ETH') {
      const usable = activeBalances.eth > MAX_ETH_GAS_RESERVE ? activeBalances.eth - MAX_ETH_GAS_RESERVE : 0n
      setAmount(formatUnits(usable, 18))
    } else {
      setAmount(formatUnits(activeBalances.weth, 18))
    }
  }

  function onWrapMaxEth() {
    if (!wrapBalances) return
    const usable = wrapBalances.eth > MAX_ETH_GAS_RESERVE ? wrapBalances.eth - MAX_ETH_GAS_RESERVE : 0n
    setWrapAmount(formatUnits(usable, 18))
    if (usable === 0n) {
      showToast('Your ETH is at or below the 0.001 ETH gas reserve MAX keeps back — enter a smaller amount manually if you still want to wrap.')
    }
  }

  function onWrapMaxWeth() {
    if (!wrapBalances) return
    setWrapAmount(formatUnits(wrapBalances.weth, 18))
    if (wrapBalances.weth === 0n) showToast('No WETH to unwrap.')
  }

  /** Build a fresh execution plan (native router or WETH-direct). */
  async function buildPlan(amountIn: bigint, fill: AmmoraV4ExactInputFill) {
    if (!selected || !wallet) throw new Error('Connect your wallet first.')
    const deadline = BigInt(Math.floor(Date.now() / 1000) + DEADLINE_SECONDS)
    const client = curveClient(selected.curve)
    if (effectivePayAsset === 'ETH') {
      if (!route || route === 'loading' || !route.route) {
        throw new Error('No native ETH route for this curve — switch to WETH.')
      }
      const plan = await planNativeCurveSwap(publicClient, client, {
        route: route.route,
        sourceFactory: FACTORY,
        curve: selected.curve,
        baseToken: route.baseToken,
        side,
        amount: amountIn,
        slippageBps,
        // Partial fill ONLY when the SDK classifier says graduation-boundary.
        allowPartialFill: fill.allowPartialFill,
        caller: wallet,
        recipient: wallet,
        deadline,
        nativeGasReserve: side === 'buy' ? NATIVE_GAS_RESERVE : undefined,
      })
      return {
        kind: 'native' as const,
        tx: plan.transaction as PreparedTx,
        approvals: plan.approvals,
        quote: plan.quote,
        expected: plan.expected,
      }
    }
    const plan = await client.planSwapExactInput({
      includedAmountIn: amountIn,
      baseForQuote: side === 'sell',
      allowPartialFill: fill.allowPartialFill,
      slippageBps,
      recipient: wallet,
      deadline,
    })
    const approvals = await planERC20Approvals(publicClient, wallet, [plan.approvalRequirement])
    return {
      kind: 'weth' as const,
      tx: plan.transaction as PreparedTx,
      approvals,
      quote: plan.quote,
      expected: null,
    }
  }

  async function executeSwap() {
    if (!selected || !wallet) return
    if (!activeQuote) {
      showToast('Amount or side changed since the last quote — wait for the fresh quote before sending.')
      return
    }
    const { fill, amountIn } = activeQuote
    if (fill.kind === 'terminal-dust' || fill.kind === 'partial') {
      showToast('This quote cannot be sent safely — see the fill explanation under the quote.')
      return
    }
    // Dust-size quotes can floor min-out to exactly 0 (verified live:
    // sell 100 raw units → 1 wei out, SDK plan minimumAmountOut 0 at
    // 1% slippage, fill "full"). Sending that has no floor at all —
    // the swap could succeed receiving zero. Block until size or
    // slippage gives a non-zero minimum.
    if (activeQuote.quote.amountOut === 0n || minOut === 0n) {
      showToast('Minimum received rounds to zero at this size — increase the amount or lower slippage before sending.')
      return
    }
    setExecLog([])
    setExecResult(null)
    // Slippage anchor: the minimum the user reviewed. Both plans below
    // re-quote at plan time and derive their on-chain floor from that
    // fresh quote, so without this check a price move during the
    // approval wait would silently re-anchor protection to the worse
    // price — the trade could send far below the reviewed minimum
    // while still claiming the chosen slippage %. A fresh expected
    // output below the reviewed minimum means the move already exceeds
    // the tolerance: stop for re-review instead of sending. The fresh
    // plan's own floor is also re-checked for the dust-zero case the
    // displayed-quote guard cannot see (price fell after display).
    const reviewedMinOut = minOut
    const checkPlanQuote = (planQuote: { amountOut: bigint; minimumAmountOut: bigint }) => {
      if (planQuote.amountOut === 0n || planQuote.minimumAmountOut === 0n) {
        throw new Error(
          'Fresh quote minimum received rounds to zero — not sending. Increase the amount or lower slippage, then re-quote.',
        )
      }
      if (planQuote.amountOut < reviewedMinOut) {
        throw new Error(
          `Price moved beyond your ${slippagePctLabel}% slippage since the reviewed quote: fresh receive ≈ ${fmt(planQuote.amountOut, outDecimals)} ${outSymbol} is below the reviewed minimum ${fmt(reviewedMinOut, outDecimals)} ${outSymbol} — not sending. Re-quote and review the new price first.`,
        )
      }
    }
    try {
      setExecStep('planning')
      log(`Planning ${side} via ${effectivePayAsset === 'ETH' ? 'native ETH router' : 'WETH directly on the curve'}…`)
      let plan = await buildPlan(amountIn, fill)
      checkPlanQuote(plan.quote)

      // Exact-amount approvals only, in SDK-planned order (reset-to-zero first if flagged).
      for (const approval of plan.approvals) {
        for (const tx of approval.transactions) {
          setExecStep('approving')
          log(
            `Approval needed: exactly ${fmt(approval.requirement.amount, side === 'buy' ? 18 : selected.decimals)} ${inSymbol} to ${shortAddr(approval.requirement.spender)}${approval.requirement.resetToZero ? ' (reset-to-zero first, per token requirement)' : ''}. Confirm in your wallet — never unlimited.`,
          )
          const hash = await simulateAndSend(wallet, tx as PreparedTx)
          setExecStep('waiting-approval')
          log(`Approval sent: ${hash} — waiting for confirmation…`)
          await waitForSuccess(hash)
          log('Approval confirmed.')
        }
      }
      if (plan.approvals.every((a) => a.transactions.length === 0)) {
        log('Allowance already sufficient — no approval transaction needed.')
      }

      // Re-plan fresh immediately before the swap signature and re-classify.
      setExecStep('replanning')
      log('Re-planning with a fresh quote immediately before signing…')
      const freshQuote = await curveClient(selected.curve).quoteExactInput(amountIn, side === 'sell')
      const freshFill = classifyAmmoraV4ExactInputFill(freshQuote, side === 'sell')
      if (freshFill.kind === 'terminal-dust' || freshFill.kind === 'partial') {
        throw new Error(
          `Fresh quote is now "${freshFill.kind}" — not sending. ${freshFill.kind === 'partial' ? 'Try a smaller amount.' : 'The curve is at its terminal boundary; wait for migration.'}`,
        )
      }
      plan = await buildPlan(amountIn, freshFill)
      checkPlanQuote(plan.quote)
      log(
        `Fresh quote: receive ≈ ${fmt(plan.quote.amountOut, outDecimals)} ${outSymbol}, min out ${fmt(plan.quote.minimumAmountOut, outDecimals)} after ${slippagePctLabel}% slippage${freshFill.kind === 'graduation-boundary' ? `, refund ≈ ${fmt(freshFill.refundableAmountIn, inDecimals)} ${inSymbol} unfilled at the graduation boundary` : ''}.`,
      )

      setExecStep('simulating')
      log('Simulating the exact transaction (eth_call) before asking for your signature…')
      setExecStep('awaiting-signature')
      const hash = await simulateAndSend(wallet, plan.tx)
      setExecStep('confirming')
      log(`Swap sent: ${hash} — waiting for confirmation…`)
      const receipt = await waitForSuccess(hash)

      let summary = `Swap confirmed in block ${receipt.blockNumber.toString()}.`
      let detail: string | undefined
      if (plan.kind === 'native' && plan.expected) {
        const decoded = decodeNativeSourceSwapReceipt(receipt, plan.expected)
        if (decoded) {
          summary = `Received ${fmt(decoded.amountOut, outDecimals)} ${outSymbol} for ${fmt(decoded.amountIn, inDecimals)} ${inSymbol}${decoded.refund > 0n ? `, refunded ${fmt(decoded.refund, inDecimals)} ${inSymbol}` : ''}.`
        } else {
          detail = 'Receipt confirmed, but the router event did not match the reviewed expectation — verify amounts on the explorer before trading again.'
        }
      } else {
        try {
          const parsed = parseAmmoraV4SwapReceipt(receipt, selected.curve, {
            trader: wallet,
            recipient: wallet,
            baseForQuote: side === 'sell',
            requestedAmountIn: amountIn,
            minimumAmountOut: plan.quote.minimumAmountOut,
          })
          summary = `Received ${fmt(parsed.amountOut, outDecimals)} ${outSymbol}; consumed ${fmt(parsed.consumedAmountIn, inDecimals)} ${inSymbol}${parsed.amountLeft > 0n ? `, returned ${fmt(parsed.amountLeft, inDecimals)} ${inSymbol} unfilled` : ''}; fee ${fmt(parsed.fee, 18)} WETH.`
        } catch {
          detail = 'Receipt confirmed, but the curve Swap event could not be reconciled with the plan — verify amounts on the explorer.'
        }
      }
      setExecResult({ hash, summary, detail })
      setLocalSwaps((prev) => {
        const next = [{ hash, summary, at: Date.now() }, ...prev].slice(0, 20)
        try { localStorage.setItem('slipstream-swaps', JSON.stringify(next)) } catch { /* display only */ }
        return next
      })
      setExecStep('done')
      log(summary)
      await refreshBalances()
      void load()
      void fetchQuote()
    } catch (e) {
      setExecStep('error')
      log(`Stopped: ${friendlyError(e)}`)
    }
  }

  async function doWrap(kind: 'wrap' | 'unwrap', amountWei: bigint) {
    if (!wallet || wrapBusy) return
    const owner = wallet
    // parseUnits accepts negatives and truncates sub-wei dust to 0:
    // never let those (or a plain 0) fail silently with no feedback.
    if (amountWei <= 0n) {
      showToast('Enter an amount above zero.')
      return
    }
    setWrapBusy(true)
    try {
      // Fresh balance read BEFORE sending: validates the amount against
      // the real balance (not a stale MAX/display value) and gives the
      // exact WETH target to poll for after confirmation. Capturing
      // "before" after the receipt raced the 15s interval refresh: if
      // that already showed the new balance, the poll waited the full
      // ~30s and still claimed "synced" without ever seeing a move.
      const tokenForRead = selected?.token ?? WETH
      const before = await readBalances(owner, tokenForRead).catch(() => null)
      if (before) {
        // Invalidate any in-flight interval refresh: its older read
        // must not land after this and revert the displayed balance.
        balSeq.current++
        setBalances({ owner, tokenAddress: tokenForRead, ...before })
        if (kind === 'wrap' && amountWei >= before.eth) {
          showToast(
            amountWei > before.eth
              ? `That exceeds your ETH balance (${fmt(before.eth, 18)} ETH). Lower the amount.`
              : 'That wraps your whole ETH balance \u2014 keep some back for gas (MAX ETH does this).',
          )
          return
        }
        if (kind === 'unwrap' && amountWei > before.weth) {
          showToast(`That exceeds your WETH balance (${fmt(before.weth, 18)} WETH). Lower the amount.`)
          return
        }
        if (kind === 'unwrap' && before.eth === 0n) {
          showToast('You need a little ETH for gas to unwrap \u2014 this wallet has none.')
          return
        }
      }
      const targetWeth = before
        ? kind === 'wrap' ? before.weth + amountWei : before.weth - amountWei
        : null
      const tx = kind === 'wrap' ? planWrap(amountWei) : planUnwrap(amountWei)
      const hash = await simulateAndSend(owner, tx)
      showToast(`${kind === 'wrap' ? 'Wrapping' : 'Unwrapping'} ${fmt(amountWei, 18)} ${kind === 'wrap' ? 'ETH \u2192 WETH' : 'WETH \u2192 ETH'}\u2026`)
      await waitForSuccess(hash)
      // RPC nodes can lag a block or two behind the receipt \u2014 poll until
      // the WETH balance reaches the expected target.
      // Reached-or-passed, not exact equality: a concurrent WETH move
      // (another wrap, an incoming transfer) overshoots the target and
      // exact equality would poll the full window then claim "still
      // syncing" over a balance that is already past the target. With
      // no pre-send read there is no target to prove sync against, so
      // a lagging first read must not be reported as synced either.
      let synced = false
      const attempts = targetWeth === null ? 3 : 10
      for (let i = 0; i < attempts && !synced; i++) {
        const fresh = await readBalances(owner, tokenForRead).catch(() => null)
        if (fresh) {
          balSeq.current++
          setBalances({ owner, tokenAddress: tokenForRead, ...fresh })
          synced =
            targetWeth !== null &&
            (kind === 'wrap' ? fresh.weth >= targetWeth : fresh.weth <= targetWeth)
        }
        if (!synced && i < attempts - 1) await new Promise((r) => setTimeout(r, 2000))
      }
      showToast(
        synced
          ? `${kind === 'wrap' ? 'Wrapped' : 'Unwrapped'} ${fmt(amountWei, 18)} \u2014 balance synced.`
          : `${kind === 'wrap' ? 'Wrapped' : 'Unwrapped'} ${fmt(amountWei, 18)} \u2014 confirmed on-chain; balance still syncing, refresh in a moment.`,
      )
      // Only reload the portfolio (incl. the slow history scan) when it
      // is on screen; entering the Wallet tab reloads it anyway. Skip
      // if the account switched mid-wrap: this closure's loadPortfolio
      // still targets the old owner and would strand the new account's
      // tab with no portfolio until the next tab entry.
      if (view === 'wallet' && walletRef.current.toLowerCase() === owner.toLowerCase()) {
        void loadPortfolio()
      }
    } catch (e) {
      showToast(friendlyError(e))
    } finally {
      setWrapBusy(false)
    }
  }

  async function executeMigrate() {
    if (!selected || !wallet) return
    setExecLog([])
    setExecResult(null)
    try {
      setExecStep('planning')
      log('Planning permissionless migrate() via the SDK curve client…')
      const plan = await curveClient(selected.curve).planMigrate()
      setExecStep('simulating')
      log('Simulating migrate() before asking for your signature…')
      setExecStep('awaiting-signature')
      const hash = await simulateAndSend(wallet, plan.transaction as PreparedTx)
      setExecStep('confirming')
      log(`migrate() sent: ${hash} — waiting for confirmation…`)
      const receipt = await waitForSuccess(hash)
      const state = await curveClient(selected.curve).getState().catch(() => null)
      const pool = state?.canonicalPool && !/^0x0+$/.test(state.canonicalPool) ? state.canonicalPool : ''
      if (pool) setCanonicalPool(pool)
      setExecResult({
        hash,
        summary: `Migration confirmed in block ${receipt.blockNumber.toString()}.${pool ? ` Canonical ARL pool: ${pool}` : ' Canonical pool not readable yet — refresh in a moment.'}`,
      })
      setExecStep('done')
      void load()
    } catch (e) {
      setExecStep('error')
      log(`Stopped: ${friendlyError(e)}`)
    }
  }

  const busy = !['idle', 'done', 'error'].includes(execStep)
  const fillBlocked =
    activeQuote &&
    (activeQuote.fill.kind === 'terminal-dust' ||
      activeQuote.fill.kind === 'partial' ||
      activeQuote.quote.amountOut === 0n ||
      minOut === 0n)

  // Slip visualizer math (estimates from SDK quotes; quote numbers authoritative).
  const slip = useMemo(() => {
    if (!activeQuote || !selected) return null
    const { quote, spotQuote, fill } = activeQuote
    const consumed = fill.consumedAmountIn
    if (consumed === 0n || quote.amountOut === 0n) return null
    const inHuman = Number(formatUnits(consumed, inDecimals))
    const outHuman = Number(formatUnits(quote.amountOut, outDecimals))
    if (!inHuman || !outHuman) return null
    // Price in ETH/WETH per token, both directions.
    const effective = side === 'buy' ? inHuman / outHuman : outHuman / inHuman
    let spot: number | null = null
    if (spotQuote && spotQuote.amountOut > 0n) {
      const sIn = Number(formatUnits(spotQuote.amountIn - spotQuote.amountLeft, inDecimals))
      const sOut = Number(formatUnits(spotQuote.amountOut, outDecimals))
      if (sIn && sOut) spot = side === 'buy' ? sIn / sOut : sOut / sIn
    }
    const impactPct =
      spot && spot > 0 ? (side === 'buy' ? (effective / spot - 1) * 100 : (1 - effective / spot) * 100) : null
    return { effective, spot, impactPct }
  }, [activeQuote, selected, inDecimals, outDecimals, side])

  // Quote-time curve state for display next to a live quote; the
  // discovery snapshot is only a fallback (see QuoteState.curveState).
  const liveCurve = activeQuote?.curveState ?? null
  const gradAfter = useMemo(() => {
    if (!selected || !activeQuote) return null
    // Fee is always quote-asset (WETH) denominated: buys add consumed-fee
    // to the reserve, sells remove amountOut+fee from it. Anchor on the
    // reserve read with the quote, not the discovery snapshot: other
    // trades move the reserve (verified live 2026-12-30: top curve
    // reserve fell 0.01872878 → 0.01862 WETH within minutes), so a
    // stale base misstated both before and after graduation %.
    const baseReserve = activeQuote.curveState?.quoteReserve ?? selected.quoteReserve
    const threshold = activeQuote.curveState?.migrationQuoteThreshold ?? selected.migrationQuoteThreshold
    const delta =
      side === 'buy'
        ? activeQuote.fill.consumedAmountIn - activeQuote.quote.fee
        : -(activeQuote.quote.amountOut + activeQuote.quote.fee)
    const after = baseReserve + delta
    return {
      before: graduationPct({ quoteReserve: baseReserve, migrationQuoteThreshold: threshold }),
      after: graduationPct({ quoteReserve: after > 0n ? after : 0n, migrationQuoteThreshold: threshold }),
    }
  }, [selected, activeQuote, side])

  return (
    <div className="wrap" data-view={view}>
      <header className="top">
        <div className="brand">
          <div className="logo" aria-hidden>≋</div>
          <div>
            <h1>Slipstream</h1>
            <div className="sub">See your slip. Trade the graduation.</div>
            <div className="sub small brand-sub2">An exchange on GIWA Sepolia, built with the Ammora SDK</div>
          </div>
        </div>
        <div className="head-actions">
          <span className="badge">Chain {CHAIN_ID}</span>
          <span className="badge warn">TESTNET ONLY</span>
          <span className="badge sdk-badge">SDK {SDK_VERSION}</span>
          {wallet ? (
            <span className="badge good" title={wallet}>
              {shortAddr(wallet)}
              {wallet.toLowerCase() === BUILDER_WALLET.toLowerCase() ? ' · builder wallet' : ''}
            </span>
          ) : (
            <button className="btn" onClick={() => void onConnect()}>Connect wallet</button>
          )}
        </div>
      </header>

      <nav className="view-nav" aria-label="Slipstream sections">
        {(
          [
            ['trade', 'Trade'],
            ['radar', 'Graduation Radar'],
            ['wallet', 'Wallet'],
            ['details', 'Curve details'],
            ['learn', 'How it works'],
          ] as [View, string][]
        ).map(([k, label]) => (
          <button key={k} className={view === k ? 'on' : ''} onClick={() => setView(k)}>
            {label}
          </button>
        ))}
      </nav>

      <div className="alert beta-alert" style={{ margin: '10px 0 16px' }}>
        <b>Beta / pre-audit testnet software.</b> GIWA Sepolia only — test assets have no real value.
        Slipstream never asks for a seed phrase or private key, never requests unlimited approvals, and
        never sends anything without your wallet confirmation. Quotes are live SDK reads; a trade counts
        only when its transaction confirms on-chain.
      </div>

      <main className="layout">
        <aside className="card radar">
          <div className="radar-head">
            <h2>Graduation Radar</h2>
            <button className="btn secondary small-btn" onClick={() => void load()}>↻ Refresh</button>
          </div>
          <p className="small">{loadNote}</p>
          <div className="exec-actions" style={{ marginBottom: 8 }}>
            <button className={`tab ${watchOnly ? 'on' : ''}`} onClick={() => setWatchOnly(!watchOnly)}>
              ★ Watchlist ({watchlist.length})
            </button>
          </div>
          <input
            className="search"
            placeholder="Search name, symbol, or address…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <div className="tabs">
            {(
              [
                ['graduation', 'Closest to graduation'],
                ['newest', 'Newest'],
                ['reserve', 'Largest reserve'],
              ] as [SortMode, string][]
            ).map(([k, label]) => (
              <button key={k} className={`tab ${sortMode === k ? 'on' : ''}`} onClick={() => setSortMode(k)}>
                {label}
              </button>
            ))}
          </div>
          {loadState === 'loading' && <p>Loading live launches…</p>}
          {loadState === 'error' && <div className="alert bad">Discovery failed. Check the RPC and refresh — no fake listings are shown.</div>}
          <div className="token-list">
            {sortedLaunches.map((l) => {
              const pct = graduationPct(l)
              const near = l.statusCode === 1 && pct >= 80
              const flags = safetyFlags(l)
              return (
                <button
                  key={l.curve}
                  className={`token-row ${selected?.curve === l.curve ? 'selected' : ''} ${near ? 'near' : ''} ${l.statusCode === 2 ? 'ready' : ''}`}
                  onClick={() => selectCurve(l.curve)}
                >
                  <span className="token-main">
                    <b>{l.name}</b> <span className="badge">{l.symbol}</span>
                    {l.pasted && <span className="badge">pasted</span>}
                    <span className={`badge ${l.statusCode === 1 ? 'good' : l.statusCode === 2 ? 'warn' : ''}`}>
                      {statusLabel(l.statusCode)}
                    </span>
                    {flags.some((f) => f.level === 'bad') && <span className="badge bad">⚠ Config #6</span>}
                  </span>
                  <span className="token-meta small">
                    Config #{l.configId.toString()} · fee {(l.feeBps / 100).toFixed(2)}% · {fmt(l.quoteReserve, 18)} WETH reserve
                  </span>
                  <span className="grad-line">
                    <span className="bar"><i style={{ width: `${pct}%` }} /></span>
                    <b>{pct.toFixed(1)}%</b>
                  </span>
                  {near && <span className="small near-note">Near the graduation boundary — a large buy may fill partially and refund the rest.</span>}
                  {l.statusCode === 2 && <span className="small near-note">Ready to migrate — open it to send the permissionless migrate().</span>}
                </button>
              )
            })}
            {loadState === 'live' && sortedLaunches.length === 0 && (
              <p className="small">
                {watchOnly && !search.trim()
                  ? watchlist.length === 0
                    ? 'No watched curves yet — open a curve and tap ☆ Watch.'
                    : `None of your ${watchlist.length} watched curve${watchlist.length === 1 ? ' is' : 's are'} in the latest discovery list (newest launches only). Open one below, or turn the watchlist filter off.`
                  : 'No launches match your search.'}
              </p>
            )}
          </div>
          {watchOnly && !search.trim() && missingWatched.length > 0 && (
            <div className="paste-box">
              <label>Watched, outside latest discovery</label>
              {missingWatched.map((c) => (
                <div key={c} className="kv">
                  <span className="mono">{shortAddr(c)}</span>
                  <button className="btn secondary small-btn" disabled={watchBusy === c} onClick={() => void openWatched(c)}>
                    {watchBusy === c ? 'Reading…' : 'Open'}
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="paste-box">
            <label>Trade a curve by address</label>
            <div className="paste-row">
              <input placeholder="0x… curve address" value={paste} onChange={(e) => setPaste(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
              <button className="btn secondary" onClick={() => void onPasteCurve()}>Load</button>
            </div>
            {pasteErr && <div className="alert bad">{pasteErr}</div>}
            <p className="small">Loaded curves are authenticated by the SDK curve client (provenance + fee-policy binding) before they can trade here.</p>
          </div>
        </aside>

        <section className="trade-col">
          {!selected && (
            <div className="card swap-card"><h2>Swap</h2><p>Waiting for live launches…</p><p className="small">{loadNote}</p></div>
          )}
          {selected && (
            <>
              <div className="card swap-card">
                <div className="swap-head">
                  <h2>{selected.name} <span className="badge">{selected.symbol}</span></h2>
                  <span className={`badge ${selected.statusCode === 1 ? 'good' : 'warn'}`}>{statusLabel(selected.statusCode)}</span>
                  <span className="tab-spacer" />
                  <button className="btn secondary small-btn" title="Watchlist" onClick={() => toggleWatch(selected.curve)}>
                    {watchlist.includes(selected.curve.toLowerCase()) ? '★ Watching' : '☆ Watch'}
                  </button>
                  <button className="btn secondary small-btn" onClick={() => {
                    const link = `${window.location.origin}${window.location.pathname}?curve=${selected.curve}`
                    if (!navigator.clipboard) { showToast(`Copy unavailable — curve link: ${link}`, 20000); return }
                    void navigator.clipboard.writeText(link)
                      .then(() => showToast('Curve link copied — share it anywhere.'))
                      .catch(() => showToast(`Copy failed — curve link: ${link}`, 20000))
                  }}>
                    Copy link
                  </button>
                </div>
                {safetyFlags(selected).map((f) => (
                  <div key={f.text} className={`alert ${f.level === 'bad' ? 'bad' : ''}`} style={{ marginBottom: 10 }}>{f.text}</div>
                ))}
                {!trading && <div className="alert" style={{ marginBottom: 10 }}>{statusExplanation(selected.statusCode)}</div>}

                <div className="tabs">
                  <button className={`tab ${side === 'buy' ? 'on' : ''}`} onClick={() => setSide('buy')}>Buy</button>
                  <button className={`tab ${side === 'sell' ? 'on' : ''}`} onClick={() => setSide('sell')}>Sell</button>
                  <span className="tab-spacer" />
                  <button
                    className={`tab ${effectivePayAsset === 'ETH' ? 'on' : ''}`}
                    disabled={!nativeAvailable}
                    title={nativeAvailable ? 'Trade native ETH through the Ammora native router' : 'No native route for this curve'}
                    onClick={() => setPayAsset('ETH')}
                  >
                    {side === 'buy' ? 'Pay ETH' : 'Receive ETH'}
                  </button>
                  <button className={`tab ${effectivePayAsset === 'WETH' ? 'on' : ''}`} onClick={() => setPayAsset('WETH')}>
                    {side === 'buy' ? 'Pay WETH' : 'Receive WETH'}
                  </button>
                </div>
                <p className="small route-note">
                  {route === 'loading' && 'Checking native ETH route on-chain…'}
                  {nativeAvailable && effectivePayAsset === 'ETH' &&
                    `Native route live: router ${shortAddr((route as { route: { router: { address: string } } }).route.router.address)} takes this curve — one transaction, no wrap${side === 'buy' ? ', no approval' : ', one exact token approval'}.`}
                  {nativeAvailable && effectivePayAsset === 'WETH' &&
                    'Trading WETH directly on the curve (exact-amount approval if allowance is short).'}
                  {route && route !== 'loading' && !route.route &&
                    `No native ETH route for this curve (${route.reason}) — trading WETH directly on the curve.`}
                </p>

                {wallet && activeBalances && side === 'buy' && effectivePayAsset === 'WETH' && (() => {
                  let need = 0n
                  try { need = parseUnits(amount.trim() || '0', 18) } catch { need = 0n }
                  if (need <= activeBalances.weth) return null
                  const short = need - activeBalances.weth
                  return (
                    <div className="alert" style={{ marginBottom: 10 }}>
                      You have {fmt(activeBalances.weth, 18)} WETH but this buy needs {fmt(need, 18)}. Only ETH?
                      Wrap it 1:1 first — one transaction, you sign.
                      <div className="exec-actions" style={{ marginTop: 8 }}>
                        <button className="btn" disabled={wrapBusy || short >= activeBalances.eth} onClick={() => void doWrap('wrap', short)}>
                          {wrapBusy ? 'Wrapping…' : `Wrap ${fmt(short, 18)} ETH → WETH`}
                        </button>
                        {short >= activeBalances.eth && <span className="small">Not enough ETH once gas is counted (balance {fmt(activeBalances.eth, 18)}) — lower the amount.</span>}
                      </div>
                    </div>
                  )
                })()}
                <label>
                  You {side === 'buy' ? 'pay' : 'sell'} ({inSymbol})
                  {wallet && activeBalances && (
                    <span className="balance-note">
                      {' '}· balance {fmt(side === 'sell' ? activeBalances.token : effectivePayAsset === 'ETH' ? activeBalances.eth : activeBalances.weth, inDecimals)} {inSymbol}
                    </span>
                  )}
                </label>
                <div className="amount-row">
                  <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" disabled={!trading} />
                  <button className="btn secondary" onClick={onMax} disabled={!wallet || !activeBalances || !trading}>MAX</button>
                </div>
                {side === 'buy' && effectivePayAsset === 'ETH' && (
                  <p className="small">MAX keeps 0.001 ETH back for gas. Native buys also reserve 0.0002 ETH for gas in the SDK plan check.</p>
                )}
                <label>Slippage tolerance (%)</label>
                <input type="number" inputMode="decimal" min={0} max={20} step={0.1} value={slippage} onChange={(e) => setSlippage(e.target.value)} disabled={!trading} />
                {!slippageValid && <p className="small">Slippage must be 0–20% — using {slippagePctLabel}% until fixed.</p>}

                <div className="quote-box">
                  {quoting && <p className="small">Quoting live via SDK curve client…</p>}
                  {amountError && trading && <div className="alert bad">{amountError}</div>}
                  {quoteErr && <div className="alert bad">{quoteErr}</div>}
                  {activeQuote && trading && (
                    <>
                      <div className="kv"><span>You receive (est.)</span><b>{fmt(activeQuote.quote.amountOut, outDecimals)} {outSymbol}</b></div>
                      <div className="kv"><span>Min. received after {slippagePctLabel}% slippage</span><b>{fmt(minOut, outDecimals)} {outSymbol}</b></div>
                      <div className="kv"><span>Curve fee</span><b>{fmt(activeQuote.quote.fee, 18)} WETH ({((liveCurve?.feeBps ?? selected.feeBps) / 100).toFixed(2)}%)</b></div>
                      <div className="kv"><span>Quote block</span><b>{activeQuote.quote.asOfBlock.toString()}</b></div>
                      {activeQuote.fill.kind === 'graduation-boundary' && (
                        <div className="alert good" style={{ marginTop: 10 }}>
                          <b>Graduation boundary.</b> This buy is larger than the curve can fill: it will consume{' '}
                          <b>{fmt(activeQuote.fill.consumedAmountIn, inDecimals)} {inSymbol}</b> and refund{' '}
                          <b>{fmt(activeQuote.fill.refundableAmountIn, inDecimals)} {inSymbol}</b> in the same transaction,
                          completing the terminal fill. Partial fill is enabled for this trade only, per the SDK fill
                          classifier — never globally. After confirmation the curve becomes Ready to migrate.
                        </div>
                      )}
                      {activeQuote.fill.kind === 'partial' && (
                        <div className="alert bad" style={{ marginTop: 10 }}>
                          <b>Partial fill — not sent.</b> Only {fmt(activeQuote.fill.consumedAmountIn, inDecimals)} of{' '}
                          {fmt(activeQuote.fill.requestedAmountIn, inDecimals)} {inSymbol} can fill, and this is not the
                          graduation boundary, so Slipstream keeps the order strict. Try a smaller amount.
                        </div>
                      )}
                      {activeQuote.fill.kind === 'terminal-dust' && (
                        <div className="alert bad" style={{ marginTop: 10 }}>
                          <b>Terminal dust — not sent.</b> The remaining curve output rounds below one raw token unit,
                          so this buy would receive zero. Wait for migration to the graduated pool.
                        </div>
                      )}
                      {activeQuote.quote.amountOut > 0n && minOut === 0n && (
                        <div className="alert bad" style={{ marginTop: 10 }}>
                          <b>Minimum received rounds to zero — not sent.</b> At this size and {slippagePctLabel}%
                          slippage the on-chain floor would be 0 {outSymbol}, so the swap could succeed receiving
                          nothing. Increase the amount or lower slippage until the minimum is above zero.
                        </div>
                      )}
                      {activeQuote.quote.amountOut === 0n && activeQuote.fill.kind !== 'terminal-dust' && (
                        <div className="alert bad" style={{ marginTop: 10 }}>
                          <b>Quote receives zero — not sent.</b> Increase the amount.
                        </div>
                      )}
                      <p className="small">Quote auto-refreshes every 15s. If the price moves beyond your slippage since this quote, the trade stops for re-review instead of sending at the worse price.</p>
                    </>
                  )}
                  {trading && quoteState && !activeQuote && !quoteErr && !amountError && <p className="small">Amount or side changed — re-quoting before this can be sent…</p>}
                  {trading && !quoteState && !quoting && !quoteErr && !amountError && <p className="small">Enter an amount for a live quote.</p>}
                </div>

                <div className="exec-actions">
                  {!wallet ? (
                    <button className="btn big" onClick={() => void onConnect()}>Connect wallet to trade</button>
                  ) : (
                    <button
                      className="btn big"
                      disabled={!trading || !activeQuote || !!fillBlocked || busy}
                      onClick={() => void executeSwap()}
                    >
                      {busy ? `Working… (${execStep})` : `${side === 'buy' ? 'Buy' : 'Sell'} ${selected.symbol} with ${effectivePayAsset}`}
                    </button>
                  )}
                  <button className="btn secondary" disabled={!trading || quoting} onClick={() => void fetchQuote()}>↻ Re-quote</button>
                </div>
                <p className="small">
                  Flow: exact-amount approval only if allowance is short → fresh re-plan + re-classify → eth_call
                  simulation → your wallet signature → receipt reconciliation. Nothing auto-sends.
                </p>

                {selected.statusCode === 2 && (
                  <div className="migrate-box">
                    <h3>Trade the boundary: migrate this curve</h3>
                    <p className="small">
                      The terminal fill is done. migrate() is permissionless — anyone can send it, and it creates the
                      canonical ARL pool. Slipstream plans it with the SDK, simulates first, and you sign.
                    </p>
                    {!wallet ? (
                      <button className="btn" onClick={() => void onConnect()}>Connect wallet to migrate</button>
                    ) : (
                      <button className="btn" disabled={busy} onClick={() => void executeMigrate()}>
                        {busy ? `Working… (${execStep})` : 'Send migrate()'}
                      </button>
                    )}
                  </div>
                )}
                {canonicalPool && (
                  <p className="small">
                    Canonical ARL pool: <a href={explorerAddress(canonicalPool)} target="_blank" rel="noreferrer" className="mono">{canonicalPool}</a>
                  </p>
                )}

                {execLog.length > 0 && (
                  <div className="exec-log">
                    {execLog.map((line, i) => <div key={i}>{line}</div>)}
                  </div>
                )}
                {execResult && (
                  <div className="result-card" ref={(el) => el?.scrollIntoView({ behavior: 'smooth', block: 'center' })}>
                    <div className="result-head">✓ Swap result</div>
                    <b>{execResult.summary}</b>
                    {execResult.detail && <div className="small">{execResult.detail}</div>}
                    {activeBalances && (
                      <div className="kv"><span>Your {selected.symbol} now</span><b>{fmt(activeBalances.token, selected.decimals)}</b></div>
                    )}
                    <div className="exec-actions">
                      <button className="btn" onClick={() => setView('wallet')}>View wallet portfolio</button>
                      <a className="btn secondary" href={explorerTx(execResult.hash)} target="_blank" rel="noreferrer">View transaction ↗</a>
                      <button className="btn secondary" onClick={() => setExecResult(null)}>Dismiss</button>
                    </div>
                  </div>
                )}
              </div>

              <div className="card slip-card">
                <h2>See your slip</h2>
                {slip && activeQuote ? (
                  <>
                    <div className="kv"><span>Spot price (small-trade estimate)</span><b>{slip.spot ? `${fmtPrice(slip.spot)} ETH / ${selected.symbol}` : '—'}</b></div>
                    <div className="kv"><span>Your effective price</span><b>{fmtPrice(slip.effective)} ETH / {selected.symbol}</b></div>
                    <div className="kv">
                      <span>Price impact</span>
                      <b className={slip.impactPct !== null && slip.impactPct > 5 ? 'impact-high' : ''}>
                        {slip.impactPct !== null ? `${slip.impactPct.toFixed(2)}%` : '—'}
                      </b>
                    </div>
                    <div className="kv"><span>Fee</span><b>{fmt(activeQuote.quote.fee, 18)} WETH</b></div>
                    <div className="kv"><span>Min. out ({slippagePctLabel}% slippage)</span><b>{fmt(minOut, outDecimals)} {outSymbol}</b></div>
                    {slip.spot && (
                      <svg className="slip-chart" viewBox="0 0 320 64" role="img" aria-label="Spot versus effective price">
                        {(() => {
                          const max = Math.max(slip.spot, slip.effective) * 1.1
                          const spotW = (slip.spot / max) * 200
                          const effW = (slip.effective / max) * 200
                          return (
                            <>
                              <text x="0" y="14" className="chart-label">Spot est.</text>
                              <rect x="80" y="4" width={spotW} height="12" rx="3" className="chart-spot" />
                              <text x="0" y="42" className="chart-label">Your price</text>
                              <rect x="80" y="32" width={effW} height="12" rx="3" className="chart-eff" />
                              <text x="80" y="60" className="chart-label">
                                {slip.impactPct !== null ? `impact ${slip.impactPct.toFixed(2)}% vs spot estimate` : ''}
                              </text>
                            </>
                          )
                        })()}
                      </svg>
                    )}
                    <p className="small">
                      Spot is estimated from a 1/1000-size SDK quote on the same curve; your effective price and all
                      amounts come from the authoritative SDK quote above. Estimates are labelled estimates.
                    </p>
                  </>
                ) : (
                  <p className="small">Enter an amount on a trading curve to see spot vs effective price and price impact.</p>
                )}
                {gradAfter && (
                  <div className="grad-path">
                    <div className="kv"><span>Graduation before → after this trade (est.)</span><b>{gradAfter.before.toFixed(2)}% → {gradAfter.after.toFixed(2)}%</b></div>
                    <div className="bar big-bar">
                      <i style={{ width: `${gradAfter.before}%` }} />
                      <em style={{ left: `${Math.min(100, gradAfter.after)}%` }} />
                    </div>
                    <p className="small">Bar: current quote reserve vs migration threshold. Marker: estimated reserve after this trade (fees excluded from the curve reserve).</p>
                  </div>
                )}
              </div>

              <div className="card details-card">
                <h2>Curve details</h2>
                <div className="kv"><span>Status</span><b>{statusLabel(liveCurve?.statusCode ?? selected.statusCode)} ({liveCurve?.statusCode ?? selected.statusCode})</b></div>
                <div className="kv"><span>Config</span><b>#{selected.configId.toString()}{selected.configId === 6n ? ' — BLOCKED' : ''}</b></div>
                <div className="kv"><span>Quote reserve</span><b>{fmt(liveCurve?.quoteReserve ?? selected.quoteReserve, 18)} WETH</b></div>
                <div className="kv"><span>Base reserve</span><b>{fmt(liveCurve?.baseReserve ?? selected.baseReserve, selected.decimals)} {selected.symbol}</b></div>
                <div className="kv"><span>Curve fee</span><b>{((liveCurve?.feeBps ?? selected.feeBps) / 100).toFixed(2)}% ({liveCurve?.feeBps ?? selected.feeBps} bps{liveCurve ? ', at quote' : ''})</b></div>
                <div className="kv"><span>Migration quote threshold</span><b>{fmt(liveCurve?.migrationQuoteThreshold ?? selected.migrationQuoteThreshold, 18)} WETH</b></div>
                <div className="kv"><span>Graduation progress</span><b>{graduationPct({ quoteReserve: liveCurve?.quoteReserve ?? selected.quoteReserve, migrationQuoteThreshold: liveCurve?.migrationQuoteThreshold ?? selected.migrationQuoteThreshold }).toFixed(2)}%</b></div>
                <div className="bar" style={{ margin: '10px 0' }}><i style={{ width: `${graduationPct({ quoteReserve: liveCurve?.quoteReserve ?? selected.quoteReserve, migrationQuoteThreshold: liveCurve?.migrationQuoteThreshold ?? selected.migrationQuoteThreshold })}%` }} /></div>
                <div className="kv"><span>Curve</span><b className="mono"><a href={explorerAddress(selected.curve)} target="_blank" rel="noreferrer">{shortAddr(selected.curve)} ↗</a></b></div>
                <div className="kv"><span>Token</span><b className="mono"><a href={explorerAddress(selected.token)} target="_blank" rel="noreferrer">{shortAddr(selected.token)} ↗</a></b></div>
                <div className="kv"><span>Creator</span><b className="mono"><a href={explorerAddress(selected.creator)} target="_blank" rel="noreferrer">{shortAddr(selected.creator)} ↗</a></b></div>
                <div className="kv"><span>WETH (from SDK deployment)</span><b className="mono"><a href={explorerAddress(WETH)} target="_blank" rel="noreferrer">{shortAddr(WETH)} ↗</a></b></div>
                {wallet && activeBalances && (
                  <>
                    <div className="kv"><span>Your ETH</span><b>{fmt(activeBalances.eth, 18)}</b></div>
                    <div className="kv"><span>Your WETH</span><b>{fmt(activeBalances.weth, 18)}</b></div>
                    <div className="kv"><span>Your {selected.symbol}</span><b>{fmt(activeBalances.token, selected.decimals)}</b></div>
                  </>
                )}
              </div>

              <div className="card activity-card">
                <h2>Recent activity</h2>
                {activityState === 'loading' && <p className="small">Reading recent swaps on this curve…</p>}
                {activityState === 'live' && activity.length === 0 && activityFailedChunks === 0 && (
                  <p className="small">No swaps on this curve in the last ~100k blocks yet. First trade could be yours.</p>
                )}
                {activityState === 'live' && activityFailedChunks > 0 && (
                  <p className="small">
                    Activity scan incomplete — {activityFailedChunks} block range{activityFailedChunks === 1 ? '' : 's'} could not be read,
                    so recent swaps may be missing{activity.length === 0 ? ' (this does not mean there were none)' : ''}. Refresh to retry.
                  </p>
                )}
                {activityState === 'error' && (
                  <p className="small">Recent activity could not be read right now — trading and quotes are unaffected.</p>
                )}
                {activityState === 'live' && activity.map((a) => (
                  <div key={`${a.hash}-${a.logIndex ?? a.blockNumber.toString()}`} className="kv">
                    <span>
                      <span className={`badge ${a.side === 'buy' ? 'good' : 'warn'}`}>{a.side === 'buy' ? 'Buy' : 'Sell'}</span>{' '}
                      <span className="mono">{shortAddr(a.trader)}</span> · block {a.blockNumber.toString()}
                    </span>
                    <b>
                      {a.side === 'buy'
                        ? `${fmt(a.amountIn - a.amountLeft, 18)} WETH → ${fmt(a.amountOut, selected.decimals)} ${selected.symbol}`
                        : `${fmt(a.amountIn - a.amountLeft, selected.decimals)} ${selected.symbol} → ${fmt(a.amountOut, 18)} WETH`}
                      {a.amountLeft > 0n && (
                        <span className="small"> ({fmt(a.amountLeft, a.side === 'buy' ? 18 : selected.decimals)} {a.side === 'buy' ? 'WETH' : selected.symbol} returned unfilled)</span>
                      )}
                      {' '}<a href={explorerTx(a.hash)} target="_blank" rel="noreferrer">↗</a>
                    </b>
                  </div>
                ))}
              </div>
            </>
          )}
        </section>
      </main>

      {view === 'wallet' && (
        <section className="wallet-view">
          <div className="card">
            <div className="radar-head">
              <h2>Wallet portfolio</h2>
              <button className="btn secondary small-btn" disabled={pfState === 'loading'} onClick={() => void loadPortfolio()}>
                {pfState === 'loading' ? 'Loading…' : '↻ Refresh'}
              </button>
            </div>
            {!portfolioAddress && (
              <>
                <p className="small">Connect your wallet to see ETH, WETH, token holdings with live sell values, and your swap history.</p>
                <div className="exec-actions">
                  <button className="btn" onClick={() => void onConnect()}>Connect wallet</button>
                  <button className="btn secondary" onClick={() => setPreviewBuilder(true)}>Preview builder wallet (read-only)</button>
                </div>
              </>
            )}
            {portfolioAddress && (
              <p className="small">
                {wallet ? 'Connected' : 'Previewing (read-only)'}: <span className="mono">{portfolioAddress}</span>
                {portfolioAddress.toLowerCase() === BUILDER_WALLET.toLowerCase() ? ' · builder wallet' : ''}
              </p>
            )}
            {pfState === 'loading' && <p>Reading balances, holdings and swap history on-chain…</p>}
            {pfState === 'error' && <div className="alert bad">Portfolio read failed: {pfNote}</div>}
            {activePortfolio && pfState !== 'loading' && (
              <>
                <div className="kv"><span>ETH</span><b>{fmt(activePortfolio.eth, 18)}</b></div>
                <div className="kv"><span>WETH</span><b>{fmt(activePortfolio.weth, 18)}</b></div>
                <div className="kv"><span>Holdings value (sell-quote est.)</span><b>{fmt(activePortfolio.holdingsValueWeth, 18)} WETH</b></div>
                <div className="kv"><span>Total (ETH + WETH + holdings)</span><b>{fmt(activePortfolio.eth + activePortfolio.weth + activePortfolio.holdingsValueWeth, 18)} ETH-equiv.</b></div>
                {(activePortfolio.unreadableBalances > 0 ||
                  activePortfolio.holdings.some((h) => h.sellValueWeth === null) ||
                  activePortfolio.holdings.some((h) => (h.sellAmountLeft ?? 0n) > 0n)) && (
                  <p className="small">
                    Holdings value excludes{' '}
                    {activePortfolio.holdings.filter((h) => h.sellValueWeth === null).length} holding(s) without a
                    live curve sell quote
                    {activePortfolio.unreadableBalances > 0
                      ? ` and ${activePortfolio.unreadableBalances} token balance(s) that could not be read`
                      : ''}
                    {activePortfolio.holdings.some((h) => (h.sellAmountLeft ?? 0n) > 0n)
                      ? `; ${activePortfolio.holdings.filter((h) => (h.sellAmountLeft ?? 0n) > 0n).length} holding(s) can only partly sell into the current reserve, so only the sellable portion is valued`
                      : ''}
                    {' '}— the total may be understated.
                  </p>
                )}
                <h3 style={{ marginTop: 16 }}>Token holdings</h3>
                {activePortfolio.holdings.length === 0 && activePortfolio.unreadableBalances === 0 && (
                  <p className="small">No holdings among the {launches.length} discovered launches yet. Buy from the Trade tab and it appears here.</p>
                )}
                <div className="token-list" style={{ maxHeight: 'none' }}>
                  {activePortfolio.holdings.map((h) => (
                    <button key={h.launch.curve} className="token-row" onClick={() => selectCurve(h.launch.curve)}>
                      <span className="token-main">
                        <b>{h.launch.name}</b> <span className="badge">{h.launch.symbol}</span>
                        <span className={`badge ${h.launch.statusCode === 1 ? 'good' : 'warn'}`}>{statusLabel(h.launch.statusCode)}</span>
                      </span>
                      <span className="token-meta small">
                        {fmt(h.balance, h.launch.decimals)} {h.launch.symbol}
                        {h.sellValueWeth !== null
                          ? ` · sell value ≈ ${fmt(h.sellValueWeth, 18)} WETH${(h.sellAmountLeft ?? 0n) > 0n ? ` (only ${fmt(h.balance - (h.sellAmountLeft ?? 0n), h.launch.decimals)} of ${fmt(h.balance, h.launch.decimals)} ${h.launch.symbol} can sell into the current reserve — sell smaller, the rest has no curve value yet)` : ''}`
                          : h.launch.statusCode !== 1
                            ? ` · curve ${statusLabel(h.launch.statusCode).toLowerCase()} — no curve sell quote`
                            : ' · sell value unreadable'}
                        {` · ${graduationPct(h.launch).toFixed(1)}% graduated`}
                      </span>
                    </button>
                  ))}
                </div>
              </>
            )}
          </div>

          <div className="card">
            <h2>Wrap / unwrap</h2>
            <p className="small">
              Curves trade WETH. If you only hold ETH, wrap it 1:1 here (canonical WETH contract, you sign,
              simulated first). Sell proceeds arrive as WETH — unwrap back to ETH any time.
            </p>
            {wrapBalances && (
              <p className="small">
                Balance{wallet ? '' : ' (preview wallet)'}: {fmt(wrapBalances.eth, 18)} ETH · {fmt(wrapBalances.weth, 18)} WETH
              </p>
            )}
            <div className="amount-row wrap-amount-row">
              <input value={wrapAmount} onChange={(e) => setWrapAmount(e.target.value)} inputMode="decimal" />
              {/* MAX amounts only ever come from the connected wallet's own
                  balances — never the read-only builder preview. */}
              <button className="btn secondary" disabled={!wrapMaxReady} title="All ETH except a gas reserve"
                onClick={onWrapMaxEth}>
                MAX ETH
              </button>
              <button className="btn secondary" disabled={!wrapMaxReady} title="All WETH"
                onClick={onWrapMaxWeth}>
                MAX WETH
              </button>
            </div>
            {wrapAmountError && <p className="small">{wrapAmountError}</p>}
            <div className="exec-actions">
              <button className="btn" disabled={!wallet || wrapBusy || parsedWrapAmount === null}
                onClick={() => { if (parsedWrapAmount !== null) void doWrap('wrap', parsedWrapAmount) }}>
                {wrapBusy ? 'Working…' : 'Wrap ETH → WETH'}
              </button>
              <button className="btn secondary" disabled={!wallet || wrapBusy || parsedWrapAmount === null}
                onClick={() => { if (parsedWrapAmount !== null) void doWrap('unwrap', parsedWrapAmount) }}>
                Unwrap WETH → ETH
              </button>
              {!wallet && <span className="small">Connect wallet to wrap.</span>}
            </div>
          </div>

          <div className="card swaps-card">
            <h2>Your swaps</h2>
            {localSwaps.length > 0 && (
              <>
                <h3>Recent results (this device)</h3>
                {localSwaps.map((r) => (
                  <div key={r.hash} className="kv">
                    <span>{new Date(r.at).toLocaleString()}</span>
                    <b>{r.summary} <a href={explorerTx(r.hash)} target="_blank" rel="noreferrer">↗</a></b>
                  </div>
                ))}
              </>
            )}
            <h3 style={{ marginTop: 14 }}>On-chain curve swaps</h3>
            {portfolioAddress && historyState === 'loading' && (
              <p className="small">Scanning the last ~200k blocks for this wallet's curve swaps…</p>
            )}
            {portfolioAddress && historyState === 'error' && (
              <p className="small">Swap-history scan failed — history is unknown, not empty. Refresh to retry.</p>
            )}
            {portfolioAddress && historyState === 'live' && historyFailedChunks > 0 && (
              <p className="small">
                History scan incomplete: {historyFailedChunks} block range(s) could not be read, so swaps in
                those ranges may be missing below. Refresh to retry.
              </p>
            )}
            {portfolioAddress && historyState === 'live' && historyFailedChunks === 0 && activeHistory.length === 0 && (
              <p className="small">
                No curve swaps found for this wallet in the last ~200k blocks
                {historyFloor > 0n ? ` (scanned back to block ${historyFloor.toString()})` : ''} across the discovered
                curves. Native-router swaps are not in this list.
              </p>
            )}
            {activeHistory.map((h, i) => (
              <div key={`${h.hash}-${h.logIndex ?? h.blockNumber.toString()}-${i}`} className="kv">
                <span>
                  <span className={`badge ${h.side === 'buy' ? 'good' : 'warn'}`}>{h.side === 'buy' ? 'Bought' : 'Sold'}</span>{' '}
                  {h.launch.symbol} · block {h.blockNumber.toString()}
                </span>
                <b>
                  {h.side === 'buy'
                    ? `${fmt(h.amountIn - h.amountLeft, 18)} WETH → ${fmt(h.amountOut, h.launch.decimals)} ${h.launch.symbol}`
                    : `${fmt(h.amountIn - h.amountLeft, h.launch.decimals)} ${h.launch.symbol} → ${fmt(h.amountOut, 18)} WETH`}
                  {h.amountLeft > 0n && (
                    <span className="small"> ({fmt(h.amountLeft, h.side === 'buy' ? 18 : h.launch.decimals)} {h.side === 'buy' ? 'WETH' : h.launch.symbol} returned unfilled)</span>
                  )}
                  {' '}<a href={explorerTx(h.hash)} target="_blank" rel="noreferrer">↗</a>
                </b>
              </div>
            ))}
          </div>
        </section>
      )}

      {view === 'learn' && (
        <section className="learn">
          <div className="card">
            <h2>How graduation works</h2>
            <div className="steps">
              <div><b>1 · Trade the curve</b><p>Every launch trades against its own bonding curve. Buys add WETH to the quote reserve and push the price up the curve; sells do the reverse.</p></div>
              <div><b>2 · Watch the boundary</b><p>Each curve has a migration quote threshold. The Graduation Radar ranks every launch by how close its reserve is to that line.</p></div>
              <div><b>3 · Graduate to a pool</b><p>At the threshold the curve becomes ReadyToMigrate. Anyone can call the permissionless migrate() — Slipstream prepares it, simulates it, and your wallet signs it. Liquidity then lives in the canonical pool.</p></div>
            </div>
          </div>
          <div className="card">
            <h2>Trade the boundary, honestly</h2>
            <p>A buy that crosses the threshold cannot fill past it. Slipstream classifies every quote with the SDK fill classifier before you sign: a graduation-boundary buy previews exactly how much is consumed and how much is refunded, and partial fill is enabled for that trade only. Partial and terminal-dust fills are blocked with a plain explanation — never sent silently.</p>
            <p>“See your slip” compares a small-trade spot estimate against your effective price, so price impact is visible before the trade, not after.</p>
          </div>
          <div className="card">
            <h2>Built on the Ammora SDK</h2>
            <div className="kv"><span>Discovery</span><b>Data API getLaunches, LaunchCreated log-scan fallback</b></div>
            <div className="kv"><span>Curve state + quotes</span><b>AmmoraV4LaunchCurveClient</b></div>
            <div className="kv"><span>Fill classification</span><b>classifyAmmoraV4ExactInputFill</b></div>
            <div className="kv"><span>Native ETH route</span><b>resolveNativeSourceRoute + planNativeCurveSwap</b></div>
            <div className="kv"><span>Migration</span><b>planMigrate, simulated before signing</b></div>
            <div className="kv"><span>Receipts</span><b>parseAmmoraV4SwapReceipt / decodeNativeSourceSwapReceipt</b></div>
            <p className="small">SDK {SDK_VERSION} · GIWA Sepolia chain {CHAIN_ID} · contract addresses come from the SDK deployment object, never hardcoded.</p>
          </div>
          <div className="card">
            <h2>Safety rules</h2>
            <p>Exact-amount approvals only, never unlimited. Every trade is re-planned and re-classified immediately before signing, simulated with eth_call from your account, and reconciled against its receipt. Config #6 launches and unusually high fees are flagged on the radar. Nothing auto-sends; your wallet confirms every transaction.</p>
          </div>
        </section>
      )}

      <nav className="mobile-nav" aria-label="Slipstream sections">
        {(
          [
            ['trade', 'Trade'],
            ['radar', 'Radar'],
            ['wallet', 'Wallet'],
            ['details', 'Details'],
            ['learn', 'Learn'],
          ] as [View, string][]
        ).map(([k, label]) => (
          <button key={k} className={view === k ? 'on' : ''} onClick={() => setView(k)}>
            {label}
            {k === 'radar' && launches.length > 0 ? <span>{launches.length}</span> : null}
          </button>
        ))}
      </nav>

      <footer className="small" style={{ marginTop: 24 }}>
        Slipstream · An exchange on GIWA Sepolia, built with the Ammora SDK (@ammora-protocol/sdk@{SDK_VERSION}) ·
        Chain {CHAIN_ID} · Testnet only, no real value. Deep-link any curve with <span className="mono">?curve=0x…</span>
      </footer>
      {toast && <div className="toast">{toast}</div>}
    </div>
  )
}
