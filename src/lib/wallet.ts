import { numberToHex, type Address, type Hex } from 'viem'
import { CHAIN_ID, CHAIN_NAME, EXPLORER, RPC_URL, publicClient } from './ammora'

const CHAIN_HEX = numberToHex(CHAIN_ID)

export function hasInjectedWallet(): boolean {
  return typeof window !== 'undefined' && !!window.ethereum
}

export async function connectWallet(): Promise<Address> {
  if (!window.ethereum) throw new Error('No injected wallet found — install MetaMask (or another EVM wallet) and reload.')
  const accounts = (await window.ethereum.request({ method: 'eth_requestAccounts' })) as string[]
  if (!accounts?.[0]) throw new Error('Wallet returned no account.')
  await ensureGiwaChain()
  return accounts[0] as Address
}

export async function ensureGiwaChain(): Promise<void> {
  if (!window.ethereum) throw new Error('No injected wallet found.')
  const current = (await window.ethereum.request({ method: 'eth_chainId' })) as string
  if (current?.toLowerCase() === CHAIN_HEX) return
  try {
    await window.ethereum.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: CHAIN_HEX }],
    })
  } catch {
    await window.ethereum.request({
      method: 'wallet_addEthereumChain',
      params: [
        {
          chainId: CHAIN_HEX,
          chainName: CHAIN_NAME,
          nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
          rpcUrls: [RPC_URL],
          blockExplorerUrls: [EXPLORER],
        },
      ],
    })
  }
  const after = (await window.ethereum.request({ method: 'eth_chainId' })) as string
  if (after?.toLowerCase() !== CHAIN_HEX) {
    throw new Error(`Please switch your wallet to ${CHAIN_NAME} (chain ${CHAIN_ID}).`)
  }
}

export interface PreparedTx {
  to: Address
  data: Hex
  value?: bigint
}

/**
 * Simulate with eth_call from the user's account, then ask the wallet to
 * send. The wallet prompt is the only signature; nothing auto-sends.
 * Returns the tx hash once broadcast (not yet confirmed).
 */
export async function simulateAndSend(from: Address, tx: PreparedTx): Promise<Hex> {
  if (!window.ethereum) throw new Error('No injected wallet found.')
  await ensureGiwaChain()
  // Preflight: a revert here means we never ask for a signature.
  await publicClient.call({ account: from, to: tx.to, data: tx.data, value: tx.value ?? 0n })
  const hash = (await window.ethereum.request({
    method: 'eth_sendTransaction',
    params: [
      {
        from,
        to: tx.to,
        data: tx.data,
        value: numberToHex(tx.value ?? 0n),
      },
    ],
  })) as Hex
  return hash
}

/** Wait for a receipt and fail honestly if it reverted. */
export async function waitForSuccess(hash: Hex) {
  const receipt = await publicClient.waitForTransactionReceipt({ hash, timeout: 180_000 })
  if (receipt.status !== 'success') {
    throw new Error(`Transaction ${hash} reverted on-chain. No swap happened; check the explorer for details.`)
  }
  return receipt
}

export function friendlyError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e)
  if (/user rejected|denied|4001/i.test(msg)) return 'You rejected the request in your wallet. Nothing was sent.'
  if (/insufficient funds/i.test(msg)) return 'Insufficient balance for this trade plus gas. Nothing was sent.'
  // Keep SDK/RPC messages but trim viem's multi-line dumps to the first lines.
  return msg.split('\n').slice(0, 4).join(' ').slice(0, 420)
}
