# Slipstream — See your slip. Trade the graduation.

A standalone exchange on **GIWA Sepolia** (chain 91342), built with the
**Ammora SDK** (`@ammora-protocol/sdk@0.4.2`, pinned exact).

Generic swap-plus-launchpad builds are common among Ammora builders.
Slipstream is the graduation exchange: it ranks every launch by how close
its curve is to graduating, shows you exactly what a trade does to the
price before you sign, and treats the graduation boundary itself as a
first-class trade.

## What it does

- **Graduation Radar** — launches ranked by graduation progress
  (quote reserve ÷ migration quote threshold), sortable by progress /
  newest / reserve, searchable, with status badges (Trading /
  Ready to migrate / Migrated), near-boundary highlighting, and safety
  flags (Config #6 blocked, unusually high curve fees).
- **See your slip** — spot price (small-trade SDK quote, labelled an
  estimate) vs your effective price, price impact %, fee, and min-out,
  plus a before→after graduation-path marker. Amounts come from the
  authoritative SDK quote; only the spot reference is an estimate.
- **Trade the boundary** — when a buy crosses the terminal fill, the SDK
  fill classifier (`classifyAmmoraV4ExactInputFill`) marks it
  `graduation-boundary`: Slipstream previews consumed vs refundable
  amounts and enables partial fill for that trade only. `partial` and
  `terminal-dust` quotes are never sent, with a plain explanation.
  When a curve is `ReadyToMigrate`, Slipstream offers the permissionless
  `migrate()` via `AmmoraV4LaunchCurveClient.planMigrate` — simulated
  first, signed by you, canonical ARL pool linked after confirmation.
- **Native ETH or WETH** — `resolveNativeSourceRoute` reads on-chain
  whether an Ammora native router takes the curve. If it does,
  `planNativeCurveSwap` trades ETH in one transaction (no wrap, no
  approval on buys; one exact token approval on sells) and
  `decodeNativeSourceSwapReceipt` reconciles the receipt. If no router
  takes the curve, Slipstream falls back to WETH directly on the curve
  via `planSwapExactInput` + its `approvalRequirement`, and shows why.
- **Deep links + paste-a-curve** — `?curve=0x…` selects a launch;
  pasted curves are authenticated by the SDK curve client (provenance +
  fee-policy binding) before they can trade.

## Discovery

Primary: the Ammora Data API through the SDK's `AmmoraDataApiClient`
(`getLaunches`, paginated, 7-second abort timeout) — the discovery
surface the SDK README intends. Fallback: `LaunchCreated` log scan of
the SDK factory backwards in 10k-block chunks via the GIWA RPC.
Either way, the API/logs only supply candidate identities: graduation
%, status, reserves, and fees are **re-read on-chain per curve** before
anything is displayed or traded on, and the UI labels which source
served the list and at what head block.

## SDK usage map

| SDK API | Where |
|---|---|
| `giwaSepoliaAutoRouteDeployment` | Every contract address, chain id, RPC, explorer (`src/lib/ammora.ts`) — nothing hardcoded |
| `AmmoraDataApiClient.getLaunches` | Primary launch discovery, paginated + abort timeout |
| `ammoraLaunchFactoryV4Abi` (`LaunchCreated`) | Fallback log-scan discovery |
| `ammoraLaunchPoolV4Abi` | Per-curve on-chain enrichment (reserves, threshold, fee, status) |
| `AmmoraV4LaunchCurveClient.getState` | Selected-curve state refresh; paste-a-curve authentication |
| `AmmoraV4LaunchCurveClient.quoteExactInput` | Live quotes (debounced) + small-trade spot estimate |
| `classifyAmmoraV4ExactInputFill` | Full / graduation-boundary / terminal-dust / partial semantics; partial fill only at the boundary |
| `resolveNativeSourceRoute` | On-chain native-ETH route check per curve |
| `planNativeCurveSwap` + `decodeNativeSourceSwapReceipt` | Native ETH buy/sell planning and receipt reconciliation |
| `AmmoraV4LaunchCurveClient.planSwapExactInput` + `approvalRequirement` | WETH-direct planning |
| `planERC20Approvals` | Exact-amount approval plans, including reset-to-zero when the token requires it |
| `parseAmmoraV4SwapReceipt` | WETH-direct receipt reconciliation |
| `AmmoraV4LaunchCurveClient.planMigrate` | Permissionless migration for ReadyToMigrate curves |

These are 0.4.2 surfaces a 0.3.9 build does not have in this form:
the native curve router (`resolveNativeSourceRoute` /
`planNativeCurveSwap` / `decodeNativeSourceSwapReceipt`), the
exact-input fill classifier, and `planMigrate` on the V4 curve client.

## Execution flow (you sign everything)

1. Connect an injected wallet; Slipstream switches/adds GIWA Sepolia.
2. Pick a launch on the radar (or deep link / paste a curve), choose
   buy/sell and ETH/WETH, enter an amount — quotes update live.
3. On trade: the SDK plans the swap. If allowance is short, you confirm
   an **exact-amount** approval (never unlimited; reset-to-zero first
   only if the SDK flags the token requires it) and Slipstream waits
   for its receipt.
4. Slipstream **re-plans with a fresh quote and re-classifies the fill**
   immediately before the swap signature; if the fill turned partial or
   terminal-dust, it stops and explains instead of sending.
5. The exact transaction is simulated with `eth_call` from your
   account. Only then does your wallet ask for the swap signature.
6. After confirmation, the receipt is decoded and reconciled against
   the reviewed plan (amounts, refund, minimum). A reverted or
   mismatched receipt is reported honestly, never dressed up as success.

## Stack

- `@ammora-protocol/sdk` **0.4.2** (exact pin; pulls `@ammora-protocol/math` 0.3.0)
- `viem` ^2.33, React 18, TypeScript, Vite 5
- Chain: GIWA Sepolia, chain ID 91342 (from the SDK deployment object)

## Run locally

```bash
npm install
npm run dev          # local dev
npm run build        # tsc + vite build → dist/
npm run preview      # preview the production build
npm run live-check   # read-only on-chain proof: discovery, quote, route, plans (sends nothing)
```

Node 20+ recommended.

## Deploy to Vercel

1. Push this repo to GitHub.
2. In Vercel: **New Project → Import** the repo. Framework preset:
   **Vite** (also pinned in `vercel.json`: build `npm run build`,
   output `dist`).
3. Deploy — no environment variables required. You get a `*.vercel.app` URL.

## Safety notes

- **Testnet only, beta / pre-audit.** GIWA Sepolia; test assets have no
  real value; no mainnet deployment is claimed.
- Never asks for a seed phrase or private key. Every transaction is
  confirmed by you in your wallet.
- Approvals are exact-amount only. Partial fill is enabled only when
  the SDK classifier returns `graduation-boundary` for that specific
  fresh quote — never globally.
- **Config #6 is flagged blocked** per Ammora graduation guidance: that
  policy can sell all base inventory and fail migration. Slipstream
  warns on any launch using it.
- Curve status labels follow the SDK lifecycle: 1 Trading,
  2 ReadyToMigrate, 3 Migrated. Non-trading curves cannot swap here;
  ReadyToMigrate curves offer `migrate()` instead.
- The builder wallet address in `src/lib/ammora.ts` is a public address
  used only to flag "builder wallet connected" in the UI. It is never
  a default recipient, spender, or signer.
