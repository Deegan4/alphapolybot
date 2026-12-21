/**
 * Read-only web page for the hosted bot. `/health` is open and says only that
 * the bot is up; everything else needs the status password. There is nothing
 * here that changes the bot.
 */

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'

export interface BotStatus {
  startedAt: number
  paperBalance: number
  halted: { reason: string; resumesAt: number } | null
  feeds: Array<{ name: string; ok: boolean; detail: string }>
  strategies: Array<{ name: string; status: string }>
  results: Array<{ name: string; trades: number; wins: number; pnl: number; note: string }>
  openPositions: Array<{ what: string; entry: number; cost: number; since: number }>
  signals: { recorded: number; resolved: number; rows: Array<{ minConfidence: number; n: number; winRate: number; avgPrice: number; avgNet: number }> }
  activity: Array<{ t: number; type: string; message: string }>
}

const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Strict-Transport-Security': 'max-age=31536000',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
}

const sha = (s: string) => createHash('sha256').update(s).digest()

/** HTTP Basic check; any user name, compared in constant time */
export function isAuthorized(header: string | undefined, password: string): boolean {
  if (!header?.startsWith('Basic ')) return false
  const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8')
  const given = decoded.slice(decoded.indexOf(':') + 1)
  return timingSafeEqual(sha(given), sha(password))
}

export function escapeHtml(s: unknown): string {
  return String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
}

const usd = (n: number) => `${n < 0 ? '-' : ''}$${Math.abs(n).toFixed(2)}`
const pct = (n: number) => `${(n * 100).toFixed(1)}%`
const utc = (t: number) => `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC`

function table(head: string[], rows: unknown[][], empty: string): string {
  if (rows.length === 0) return `<p class="dim">${escapeHtml(empty)}</p>`
  const cells = (tag: string, r: unknown[]) => `<tr>${r.map(c => `<${tag}>${escapeHtml(c)}</${tag}>`).join('')}</tr>`
  return `<div class="scroll"><table><thead>${cells('th', head)}</thead><tbody>${rows.map(r => cells('td', r)).join('')}</tbody></table></div>`
}

export function renderPage(s: BotStatus, now = Date.now()): string {
  const hours = ((now - s.startedAt) / 3_600_000).toFixed(1)
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="30">
<title>AlphaPolyBot dry run</title><style>
body{background:#0b0f0c;color:#d7e4da;font:15px/1.5 system-ui,sans-serif;max-width:900px;margin:0 auto;padding:20px 16px 60px}
h1{font-size:22px;margin:0}h2{font-size:16px;margin:28px 0 8px;color:#7ddc9a}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:6px 12px 6px 0;border-bottom:1px solid #223028;font-variant-numeric:tabular-nums}
th{color:#8fa396;font-weight:500}.dim{color:#8fa396}.scroll{overflow-x:auto}
.halt{background:#3a1d12;border:1px solid #a9552f;padding:10px 12px;border-radius:6px}
</style></head><body>
<h1>AlphaPolyBot dry run</h1>
<p class="dim">Simulated trades only, against a pretend ${escapeHtml(usd(s.paperBalance))} balance. Up ${hours} h. Refreshes every 30 s.</p>
${s.halted ? `<p class="halt">Trading paused by the risk limits: ${escapeHtml(s.halted.reason)}. Resumes ${escapeHtml(utc(s.halted.resumesAt))}.</p>` : ''}
<h2>Results</h2>${table(['Strategy', 'Closed trades', 'Won', 'Profit or loss', ''], s.results.map(r => [r.name, r.trades, r.trades ? pct(r.wins / r.trades) : '-', usd(r.pnl), r.note]), 'No strategies running.')}
<h2>Open positions</h2>${table(['Position', 'Entry', 'Cost', 'Opened'], s.openPositions.map(p => [p.what, p.entry < 1 ? p.entry.toFixed(3) : usd(p.entry), usd(p.cost), utc(p.since)]), 'None open.')}
<h2>Crypto Up/Down signal, held to the end of each window</h2>
<p class="dim">${s.signals.recorded} readings recorded, ${s.signals.resolved} with a known result. Returns are after exchange fees.</p>
${table(['Confidence at least', 'Windows', 'Won', 'Average price', 'Average return'], s.signals.rows.map(r => [pct(r.minConfidence), r.n, r.n ? pct(r.winRate) : '-', r.n ? usd(r.avgPrice) : '-', r.n ? pct(r.avgNet) : '-']), 'Nothing recorded yet.')}
<h2>Health</h2>${table(['Part', 'State', ''], [...s.strategies.map(x => [x.name, x.status, '']), ...s.feeds.map(f => [f.name, f.ok ? 'ok' : 'down', f.detail])], '')}
<h2>Recent activity</h2>${table(['When', 'Type', 'What happened'], s.activity.map(a => [utc(a.t), a.type, a.message]), 'Nothing yet.')}
</body></html>`
}

export function createStatusServer(opts: { password: string | null; isReady: () => boolean; getStatus: () => BotStatus }): Server {
  const send = (res: ServerResponse, code: number, type: string, body: string, extra: Record<string, string> = {}) => {
    res.writeHead(code, { ...HEADERS, 'Content-Type': `${type}; charset=utf-8`, ...extra })
    res.end(body)
  }
  return createServer((req: IncomingMessage, res: ServerResponse) => {
    const pathname = (req.url ?? '/').split('?')[0]
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'text/plain', 'Method not allowed', { Allow: 'GET, HEAD' })
    if (pathname === '/health') {
      const ready = opts.isReady()
      return send(res, ready ? 200 : 503, 'application/json', JSON.stringify({ ok: ready }))
    }
    if (!opts.password) return send(res, 404, 'text/plain', 'The status page is off: set STATUS_PASSWORD to turn it on.')
    if (!isAuthorized(req.headers.authorization, opts.password)) {
      return send(res, 401, 'text/plain', 'Password required', { 'WWW-Authenticate': 'Basic realm="AlphaPolyBot", charset="UTF-8"' })
    }
    try {
      if (pathname === '/') return send(res, 200, 'text/html', renderPage(opts.getStatus()))
      if (pathname === '/api/status') return send(res, 200, 'application/json', JSON.stringify(opts.getStatus()))
    } catch (err) {
      console.error('[Status] Failed to build the page:', err)
      return send(res, 500, 'text/plain', 'Could not build the status page')
    }
    return send(res, 404, 'text/plain', 'Not found')
  })
}
