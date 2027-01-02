'use strict'
// BDS + bot co-hosted service (Render free tier prototype).
//
// One process tree:
//   - bedrock_server (BDS 1.26.71.1, online-mode=false) on 127.0.0.1:19132
//   - HTTP server on $PORT: health, /v1/join* signalling proxy to BDS,
//     token-protected control endpoints (/command, /status, /world/export)
//   - bot (bedrock-protocol, offline + self-signed NetherNet identity)
//     joins the local BDS as BOT_USERNAME. No Microsoft account needed:
//     BDS accepts a self-signed identity assertion when online-mode=false
//     (verified locally 2027-01-02: iss=self, cpk/x5u = DER public key).
//
// External players (Switch via BedrockTogether) reach signalling through
// https://<service>.onrender.com:443/v1/join. Whether the WebRTC media
// path (UDP) can traverse Render's inbound-HTTP-only edge is UNVERIFIED;
// Render does not forward inbound UDP. See README.md.

const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const bedrock = require('bedrock-protocol')
const { BotCore } = require('./bot-core')

const PORT = Number(process.env.PORT || 10000)
const BDS_DIR = process.env.BDS_DIR || '/app/bds'
const BDS_PORT = Number(process.env.BDS_PORT || 19132)
const BOT_USERNAME = process.env.BOT_USERNAME || 'Muse3959'
const MC_VERSION = process.env.MC_VERSION || '1.26.70'
const CONTROL_TOKEN = process.env.CONTROL_TOKEN || ''

function log (...args) { console.log(new Date().toISOString(), ...args) }

// ---------- self-signed NetherNet identity ----------
// bedrock-protocol only attaches a=identity when it has a multiplayer
// token from Microsoft auth. For offline BDS we mint the same self-signed
// token shape its login code uses (iss=self) and inject it into the
// nethernet client before the SDP offer is created.
function uuidV3 (name) {
  const ns = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex')
  const hash = crypto.createHash('md5').update(ns).update(name).digest()
  hash[6] = (hash[6] & 0x0f) | 0x30
  hash[8] = (hash[8] & 0x3f) | 0x80
  const h = hash.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function makeSelfSignedIdentity (username) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-384' })
  const der = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const b64url = b => Buffer.from(b).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const uuid = uuidV3(username) // matches bedrock-protocol offline profile uuid
  const header = b64url(JSON.stringify({ alg: 'ES384', x5u: der }))
  const payload = b64url(JSON.stringify({
    cpk: der,
    xid: '0',
    xname: username,
    identity: uuid,
    leguuid: uuid,
    mid: '',
    iss: 'self',
    aud: 'api://auth-minecraft-services/multiplayer',
    nbf: 0,
    iat: now,
    exp: now + 3600
  }))
  const sig = crypto.sign('SHA384', Buffer.from(`${header}.${payload}`),
    { key: privateKey, dsaEncoding: 'ieee-p1363' })
  return { privateKey, token: `${header}.${payload}.${b64url(sig)}`, domain: 'self' }
}

let pendingIdentity = null
{
  const { Client: NetherClient, SignalStructure, SignalType } = require('nethernet')
  const origConnect = NetherClient.prototype.connect
  NetherClient.prototype.connect = function () {
    const self = this
    if (pendingIdentity && !this.identity) {
      this.identity = pendingIdentity
      pendingIdentity = null
      log('[bot] attached self-signed identity')
    }
    // HTTP signalling to the local BDS (bedrock-protocol only ships
    // LAN/services signalling; BDS wants POST /v1/join/<networkId>).
    this.signalHandler = async (signal) => {
      if (signal.type !== SignalType.ConnectRequest) return
      try {
        const res = await fetch(`http://127.0.0.1:${BDS_PORT}/v1/join/${self.networkId.toString()}`, {
          method: 'POST',
          headers: { 'content-type': 'application/sdp' },
          body: signal.data
        })
        const text = await res.text()
        log('[signalling] POST /v1/join ->', res.status, JSON.stringify(text.slice(0, 40)))
        if (text.startsWith('v=')) {
          self.handleSignal(new SignalStructure(SignalType.ConnectResponse, signal.connectionId, text, self.serverNetworkId))
        } else {
          self.handleSignal(new SignalStructure(SignalType.ConnectError, signal.connectionId, text.trim() || '0', self.serverNetworkId))
        }
      } catch (e) {
        log('[signalling] fetch failed', e && e.message)
      }
    }
    return origConnect.call(this)
  }
}

// ---------- BDS child process ----------
let bds = null
let bdsReady = false
function startBds () {
  const exe = path.join(BDS_DIR, 'bedrock_server')
  if (!fs.existsSync(exe)) {
    log('[bds] not found at', exe, '- running bot/control only')
    return
  }
  // Apply our server.properties (kept in repo, copied over the image one)
  const propsSrc = path.join(__dirname, 'server.properties')
  if (fs.existsSync(propsSrc)) {
    fs.copyFileSync(propsSrc, path.join(BDS_DIR, 'server.properties'))
  }
  bds = spawn(exe, [], {
    cwd: BDS_DIR,
    env: { ...process.env, LD_LIBRARY_PATH: BDS_DIR },
    stdio: ['pipe', 'pipe', 'pipe']
  })
  const onLine = (buf) => {
    for (const line of buf.toString().split('\n')) {
      if (!line.trim()) continue
      log('[bds]', line.trim().slice(0, 200))
      if (line.includes('Server started')) bdsReady = true
      if (line.includes('Player connected')) log('[bds] *** player connected ***')
    }
  }
  bds.stdout.on('data', onLine)
  bds.stderr.on('data', onLine)
  bds.on('exit', (code) => {
    log('[bds] exited', code)
    bdsReady = false
    bds = null
    setTimeout(startBds, 5000)
  })
}

// ---------- bot ----------
const bot = new BotCore(BOT_USERNAME)
let botClient = null
let botPhase = 'idle'
let reconnectTimer = null

function connectBot () {
  if (botClient) return
  botPhase = 'connecting'
  pendingIdentity = makeSelfSignedIdentity(BOT_USERNAME)
  const client = bedrock.createClient({
    host: '127.0.0.1',
    port: BDS_PORT,
    username: BOT_USERNAME,
    offline: true,
    transport: 'nethernet',
    raknetBackend: 'jsp-raknet',
    skipPing: true,
    nethernet: { networkId: 1n, signalling: 'lan' },
    version: MC_VERSION
  })
  botClient = client
  bot.attach(client)
  client.on('spawn', () => { botPhase = 'spawned'; log('[bot] spawned in BDS world') })
  client.on('kick', (p) => log('[bot] kick', JSON.stringify(p).slice(0, 200)))
  const onGone = (why) => {
    if (botClient !== client) return
    log('[bot] disconnected:', why)
    botClient = null
    bot.state.spawned = false
    botPhase = 'disconnected'
    clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(connectBot, 10000)
  }
  client.on('close', () => onGone('close'))
  client.on('error', (e) => { log('[bot] error', e && e.message); onGone('error') })
}

// ---------- HTTP ----------
function sendJson (res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(body)
}
function authorized (req) {
  if (!CONTROL_TOKEN) return false
  const h = req.headers.authorization || ''
  const given = h.startsWith('Bearer ') ? h.slice(7) : ''
  return given.length === CONTROL_TOKEN.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(CONTROL_TOKEN))
}
function readBody (req) {
  return new Promise((resolve) => {
    let data = ''
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy() })
    req.on('end', () => resolve(data))
  })
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const p = url.pathname
  try {
    if (p === '/' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, service: 'muse-bds-bot', bdsReady, botPhase, botSpawned: bot.state.spawned })
    }
    // NetherNet signalling proxy for external players
    if (p.startsWith('/v1/join')) {
      const upstream = await fetch(`http://127.0.0.1:${BDS_PORT}${p}`, {
        method: req.method,
        headers: { 'content-type': req.headers['content-type'] || 'application/sdp' },
        body: req.method === 'POST' ? await readBody(req) : undefined
      })
      const text = await upstream.text()
      log('[proxy]', req.method, p, '->', upstream.status, JSON.stringify(text.slice(0, 40)))
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'text/plain' })
      return res.end(text)
    }
    if (!authorized(req)) return sendJson(res, 401, { ok: false, error: 'unauthorized' })
    if (p === '/status' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true, bdsReady, botPhase,
        bot: bot.status ? bot.status() : { spawned: bot.state.spawned, position: bot.state.position },
        memoryMB: Math.round(process.memoryUsage().rss / 1048576)
      })
    }
    if (p === '/command' && req.method === 'POST') {
      const body = JSON.parse(await readBody(req) || '{}')
      const result = bot.handleCommand(String(body.command || ''))
      return sendJson(res, 200, { ok: true, result })
    }
    if (p === '/bot/reconnect' && req.method === 'POST') {
      if (botClient) { try { botClient.close() } catch {} botClient = null }
      connectBot()
      return sendJson(res, 200, { ok: true, botPhase })
    }
    if (p === '/world/export' && req.method === 'GET') {
      // Stream a tar.gz of the world so it can be backed up before the
      // ephemeral filesystem is wiped (spin-down / redeploy).
      const worldsDir = path.join(BDS_DIR, 'worlds')
      if (!fs.existsSync(worldsDir)) return sendJson(res, 404, { ok: false, error: 'no worlds dir' })
      res.writeHead(200, { 'content-type': 'application/gzip' })
      const tar = spawn('tar', ['-czf', '-', '-C', BDS_DIR, 'worlds'])
      tar.stdout.pipe(res)
      tar.on('error', () => res.end())
      return
    }
    return sendJson(res, 404, { ok: false, error: 'not found' })
  } catch (e) {
    log('[http] error', e && e.message)
    if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(e && e.message) })
  }
})

server.listen(PORT, '0.0.0.0', () => log('[http] listening on', PORT))
startBds()
// Give BDS time to open signalling, then join as the bot. Retry loop in
// connectBot handles BDS restarts.
setTimeout(connectBot, 15000)
