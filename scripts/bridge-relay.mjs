#!/usr/bin/env node
/* eslint-env node */
/**
 * Phone bridge relay — connects the browser bot tab to the PulseBoard iOS app.
 *
 *   bot tab ──ws://localhost:4010/bot──▶ relay ◀──wss://<mac>.ts.net:4443/client?token=…── iPhone
 *
 * - :4010 (plain ws) listens on 127.0.0.1 only: the bot tab and local simulators.
 * - :4443 (wss) listens on all interfaces with a Tailscale-issued cert (`tailscale cert`, cached in .bridge-tls/)
 *   so iOS connects without App Transport Security exceptions.
 * - /bot: loopback only, Origin must be the local dev server. Pushes snapshots/activity, receives commands.
 * - /client: loopback or Tailscale addresses only, plus a pairing token (stored in .bridge-token).
 * The relay keeps the last snapshot + recent activity so a phone gets state the moment it connects.
 *
 * Run: npm run bridge
 */
import { WebSocketServer } from 'ws'
import { createServer } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const PORT = Number(process.env.BRIDGE_PORT || 4010)
const TLS_PORT = Number(process.env.BRIDGE_TLS_PORT || 4443)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TOKEN_FILE = path.join(ROOT, '.bridge-token')
const TLS_DIR = path.join(ROOT, '.bridge-tls')
const BOT_ORIGINS = new Set(
  (process.env.BRIDGE_BOT_ORIGINS || 'http://localhost:4000,http://127.0.0.1:4000').split(','),
)
const ACTIVITY_BUFFER = 150

function loadToken() {
  if (process.env.BRIDGE_TOKEN) return process.env.BRIDGE_TOKEN
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, 'utf8').trim()
  const token = randomBytes(18).toString('base64url')
  writeFileSync(TOKEN_FILE, token + '\n', { mode: 0o600 })
  return token
}

const TOKEN = loadToken()

function tokenOk(candidate) {
  if (!candidate) return false
  const a = Buffer.from(candidate)
  const b = Buffer.from(TOKEN)
  return a.length === b.length && timingSafeEqual(a, b)
}

function normalizeAddr(addr = '') {
  return addr.startsWith('::ffff:') ? addr.slice(7) : addr
}

function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1'
}

// Tailscale assigns 100.64.0.0/10 (IPv4) and fd7a:115c:a1e0::/48 (IPv6).
function isTailnet(addr) {
  if (addr.toLowerCase().startsWith('fd7a:115c:a1e0:')) return true
  const parts = addr.split('.').map(Number)
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127
}

function tailscale(args) {
  for (const bin of ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    try {
      return execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  throw new Error('tailscale CLI not found')
}

function magicDnsName() {
  const self = JSON.parse(tailscale(['status', '--json'])).Self
  return self?.DNSName?.replace(/\.$/, '') || null
}

/** Fetches (or renews from tailscaled's cache) a Let's Encrypt cert for this Mac's MagicDNS name. */
function loadTls(name) {
  mkdirSync(TLS_DIR, { recursive: true, mode: 0o700 })
  const cert = path.join(TLS_DIR, `${name}.crt`)
  const key = path.join(TLS_DIR, `${name}.key`)
  tailscale(['cert', '--cert-file', cert, '--key-file', key, name])
  return { cert: readFileSync(cert), key: readFileSync(key) }
}

let bot = null
let lastSnapshot = null
const activity = []
const clients = new Set()
const pendingAcks = new Map() // command id → client socket

function send(ws, msg) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg))
}

function broadcast(msg) {
  const raw = JSON.stringify(msg)
  for (const c of clients) if (c.readyState === c.OPEN) c.send(raw)
}

function log(...args) {
  console.log(new Date().toISOString().slice(11, 19), '[bridge]', ...args)
}

function onRequest(req, res) {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, botOnline: !!bot, clients: clients.size }))
    return
  }
  res.writeHead(404).end()
}

const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 })

function onUpgrade(req, socket, head) {
  const url = new URL(req.url, 'http://relay')
  const addr = normalizeAddr(req.socket.remoteAddress)

  let role = null
  if (url.pathname === '/bot') {
    if (isLoopback(addr) && BOT_ORIGINS.has(req.headers.origin)) role = 'bot'
  } else if (url.pathname === '/client') {
    if ((isLoopback(addr) || isTailnet(addr)) && tokenOk(url.searchParams.get('token'))) role = 'client'
  }

  if (!role) {
    log(`rejected ${url.pathname} from ${addr} (origin ${req.headers.origin ?? 'none'})`)
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
    socket.destroy()
    return
  }

  wss.handleUpgrade(req, socket, head, (ws) => {
    ws.isAlive = true
    ws.on('pong', () => { ws.isAlive = true })
    role === 'bot' ? attachBot(ws) : attachClient(ws, addr)
  })
}

function attachBot(ws) {
  if (bot) bot.terminate()
  bot = ws
  log('bot tab connected')
  broadcast({ t: 'bot', online: true })

  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(raw) } catch { return }
    if (msg.t === 'snapshot') {
      lastSnapshot = msg.data
      broadcast(msg)
    } else if (msg.t === 'activity') {
      activity.unshift(msg.data)
      activity.length = Math.min(activity.length, ACTIVITY_BUFFER)
      broadcast(msg)
    } else if (msg.t === 'activityBatch' && Array.isArray(msg.data)) {
      activity.splice(0, activity.length, ...msg.data.slice(0, ACTIVITY_BUFFER))
      broadcast(msg)
    } else if (msg.t === 'ack') {
      send(pendingAcks.get(msg.id), msg)
      pendingAcks.delete(msg.id)
    }
  })

  ws.on('close', () => {
    if (bot !== ws) return
    bot = null
    log('bot tab disconnected')
    broadcast({ t: 'bot', online: false })
  })
}

function attachClient(ws, addr) {
  clients.add(ws)
  log(`phone connected from ${addr} (${clients.size} total)`)
  send(ws, { t: 'hello', botOnline: !!bot, snapshot: lastSnapshot, activity })

  ws.on('message', (raw) => {
    let msg
    try { msg = JSON.parse(raw) } catch { return }
    if (msg.t !== 'cmd' || typeof msg.id !== 'string' || typeof msg.cmd !== 'string') return
    if (!bot) {
      send(ws, { t: 'ack', id: msg.id, ok: false, error: 'Bot tab is not connected' })
      return
    }
    log(`cmd ${msg.cmd} ${JSON.stringify(msg.args ?? {})}`)
    pendingAcks.set(msg.id, ws)
    setTimeout(() => {
      if (pendingAcks.get(msg.id) === ws) {
        pendingAcks.delete(msg.id)
        send(ws, { t: 'ack', id: msg.id, ok: false, error: 'Bot did not respond in time' })
      }
    }, 30_000)
    send(bot, { t: 'cmd', id: msg.id, cmd: msg.cmd, args: msg.args ?? {} })
  })

  ws.on('close', () => {
    clients.delete(ws)
    log(`phone disconnected (${clients.size} left)`)
  })
}

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue }
    ws.isAlive = false
    ws.ping()
  }
}, 20_000)

const local = createServer(onRequest)
local.on('upgrade', onUpgrade)
local.listen(PORT, '127.0.0.1', () => log(`local ws on 127.0.0.1:${PORT} (bot tab + simulator)`))

let phoneUrl = null
try {
  const name = magicDnsName()
  if (!name) throw new Error('MagicDNS name unavailable')
  const tls = createTlsServer(loadTls(name), onRequest)
  tls.on('upgrade', onUpgrade)
  tls.on('connection', (sock) => log(`tcp connect from ${normalizeAddr(sock.remoteAddress)}`))
  tls.on('tlsClientError', (err, sock) => log(`tls error from ${normalizeAddr(sock?.remoteAddress)}: ${err.code || err.message}`))
  // '::' is dual-stack: iOS prefers the tailnet IPv6 address (fd7a:…) when MagicDNS returns both.
  tls.listen(TLS_PORT, '::', () => log(`tailnet wss on ${name}:${TLS_PORT}`))
  phoneUrl = `${name}:${TLS_PORT}`
} catch (error) {
  log(`TLS disabled — phones can't connect: ${String(error.message || error).split('\n')[0]}`)
  log('Enable MagicDNS + HTTPS certificates in the Tailscale admin console, then restart.')
}

console.log('')
console.log('  PulseBoard pairing')
console.log(`  Host:  ${phoneUrl ?? '<unavailable>'}`)
console.log(`  Token: ${TOKEN}`)
if (phoneUrl) console.log(`  Link:  pulseboard://pair?host=${phoneUrl}&token=${TOKEN}`)
console.log('')
console.log('  Bot tab connects automatically from http://localhost:4000 (npm run dev).')
