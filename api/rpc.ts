// Same-origin JSON-RPC proxy to the GIWA Sepolia RPC.
// Some mobile networks / browsers fail direct cross-origin RPC calls
// (observed on the builder's phone: eth_blockNumber request failed while
// the RPC itself was healthy). Routing reads through this function keeps
// discovery, quotes and simulation working everywhere. Read-only proxy:
// it forwards the JSON-RPC body verbatim and returns the response.
// Transactions are still signed and sent by the user's own wallet.
const RPC_URL = 'https://sepolia-rpc.giwa.io'

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'POST only' })
    return
  }
  try {
    const body = typeof req.body === 'string' ? req.body : JSON.stringify(req.body)
    const upstream = await fetch(RPC_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    })
    const text = await upstream.text()
    res.status(upstream.status)
    res.setHeader('content-type', 'application/json')
    res.send(text)
  } catch (e) {
    res.status(502).json({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32603, message: `RPC proxy upstream failed: ${String(e)}` },
    })
  }
}
