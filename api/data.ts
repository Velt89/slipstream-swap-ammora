// Same-origin proxy for the Ammora Data API (discovery candidates only;
// every value shown or traded on is re-read on-chain). Avoids mobile
// cross-origin failures against the fly.dev host.
const DATA_API = 'https://ammora-giwa-sepolia-data.fly.dev'

export default async function handler(req: any, res: any) {
  const path = typeof req.query?.path === 'string' ? req.query.path : ''
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries(req.query ?? {})) {
    if (k === 'path') continue
    if (typeof v === 'string') qs.set(k, v)
  }
  const url = `${DATA_API}/${path}${qs.toString() ? `?${qs.toString()}` : ''}`
  // Bound the upstream wait: a dead Data API previously left this
  // function hanging until the platform timeout (observed >35s) on
  // every page load, long after the browser client had aborted and
  // fallen back to the log scan. 2.5s is generous for a healthy API;
  // past it, fail fast with an honest 502.
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 2500)
  try {
    const upstream = await fetch(url, {
      method: req.method,
      headers: { accept: 'application/json' },
      signal: controller.signal,
    })
    const text = await upstream.text()
    res.status(upstream.status)
    res.setHeader('content-type', upstream.headers.get('content-type') ?? 'application/json')
    res.send(text)
  } catch (e) {
    res.status(502).json({ error: `Data API proxy upstream failed: ${String(e)}` })
  } finally {
    clearTimeout(timer)
  }
}
