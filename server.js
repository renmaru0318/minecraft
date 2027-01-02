'use strict'
// Muse Minecraft bot — Render free web service edition.
//
// - HTTP control endpoint (secret token required) so Muse can send commands
//   like "jump" from chat.
// - Joins a friend's Xbox world (Switch) as the bot account via
//   bedrock-protocol online auth (device code) + world.pickSession.
// - Outbound UDP self-test (STUN) to verify WebRTC/NetherNet can work here.
//
// Environment variables:
//   PORT                Render sets this (default 10000)
//   CONTROL_TOKEN       required secret for all non-health endpoints
//   MC_USERNAME         bot gamertag (default Muse3959)
//   MC_VERSION          bedrock version for protocol data (default 1.26.70)
//   JOIN_HOST_GAMERTAG  whose world to join (default renmaru0318)
//   AUTH_CACHE_B64      exported auth cache (see auth-cache.js) — secret
//   CACHE_SYNC_URL / CACHE_SYNC_TOKEN   optional external cache storage
//   AUTO_JOIN           "1" to start joining as soon as the service boots

const http = require('http')
const dgram = require('dgram')
const dns = require('dns')
const crypto = require('crypto')
const bedrock = require('bedrock-protocol')
const { Authflow, Titles } = require('prismarine-auth')
const { BotCore } = require('./bot-core')
const { AuthCacheStore } = require('./auth-cache')
const { createFriendClient } = require('./friend')
const { createSessionClient, patchXboxClient } = require('./sessions')
const { createServerClient, probeServer, udpPing, getJoinDiag } = require('./join-server')
const { JavaBot, probeJava } = require('./java-bot')
try {
  patchXboxClient(require('prismarine-xbox-services').XboxClient, log)
} catch (e) {
  console.error('invite-handle patch failed:', e.message)
}

const PORT = Number(process.env.PORT || 10000)
const CONTROL_TOKEN = process.env.CONTROL_TOKEN || ''
const USERNAME = process.env.MC_USERNAME || 'Muse3959'
const MC_VERSION = process.env.MC_VERSION || '1.26.70'
const DEFAULT_HOST = process.env.JOIN_HOST_GAMERTAG || 'renmaru0318'

function log (...args) { console.log(new Date().toISOString(), ...args) }

const core = new BotCore(USERNAME)
const javaBot = new JavaBot(process.env.JAVA_USERNAME || 'Muse')
const authCache = new AuthCacheStore().seedFromEnv()

let syncTimer = null
authCache.onChange = () => {
  if (!process.env.CACHE_SYNC_URL) return
  clearTimeout(syncTimer)
  syncTimer = setTimeout(() => authCache.saveToSyncUrl(), 3000)
}

const session = {
  phase: 'idle', // idle | waiting_code | picking_session | connecting | spawned | error | disconnected
  deviceCode: null, // { userCode, verificationUri, message, expiresAt }
  sessionsSeen: null, // summaries from pickSession
  pendingPick: null, // { resolve, sessions, timer }
  lastError: null,
  startedAt: null,
  spawnedAt: null,
  authCheck: null, // result of POST /auth/preauth
  authDiag: null, // result of POST /auth/diag (stepwise, with variants)
  hostGamertag: DEFAULT_HOST,
  serverTarget: null, // { host, port, mode } for /join-server
  signalling: null, // last /v1/join response summary
  udpTest: null
}
let client = null
let preauthPromise = null

// Authenticate (device code if needed) and fetch the Minecraft Bedrock
// login chain + multiplayer token WITHOUT joining a world. This is the
// exact call that 401s at multiplayer.minecraft.net/authentication, so it
// verifies the account/title combination before bothering with invites.
// Runs in the background: device-code approval can take minutes, and the
// Xbox HTTP layer's 15s deadline would abort a join-driven sign-in.
// Run the Bedrock auth chain step by step so a failure names the exact
// request that broke (title token vs XSTS vs multiplayer chain vs
// PlayFab vs franchise services). Step errors keep only the message
// (status + response body summary); token values are never recorded.
async function runAuthSteps (authflow, version) {
  const keyPair = crypto.generateKeyPairSync('ec', { namedCurve: 'secp384r1' })
  const clientX509 = keyPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const steps = []
  const step = async (name, fn) => {
    const t0 = Date.now()
    try {
      const out = await fn()
      steps.push({ name, ok: true, ms: Date.now() - t0 })
      return out
    } catch (e) {
      const error = String(e && e.message || e).slice(0, 300)
      steps.push({ name, ok: false, ms: Date.now() - t0, error })
      const err = new Error(`${name}: ${error}`)
      err.step = name
      err.steps = steps
      throw err
    }
  }
  // Xbox title/user/device -> XSTS for multiplayer.minecraft.net.
  // A 400 here with no titleToken in cache means title.auth rejected
  // the request (device type/version or account state).
  await step('xsts-multiplayer', () => authflow.getXboxToken('https://multiplayer.minecraft.net/'))
  const chain = await step('chain', () => authflow.getMinecraftBedrockChain(clientX509))
  await step('playfab', async () => {
    const pf = await authflow.getPlayfabLogin()
    if (!pf || !pf.SessionTicket) throw new Error('no PlayFab session ticket')
  })
  await step('services', async () => {
    const svc = await authflow.getMinecraftBedrockServicesToken({ version })
    if (!svc || !svc.mcToken) throw new Error('no services mcToken')
  })
  const token = await step('multiplayer-token', () => authflow.getMinecraftBedrockMultiplayerToken(clientX509, { version }))
  return { chain, token, steps }
}

function recordAuthResult (loginData, steps) {
  let titleId = null
  try {
    const payload = JSON.parse(Buffer.from(loginData.chain[1].split('.')[1], 'base64').toString())
    titleId = payload.extraData?.titleId || null
  } catch {}
  session.authCheck = {
    ok: true,
    at: Date.now(),
    chainLength: loginData.chain.length,
    hasMultiplayerToken: Boolean(loginData.token),
    titleId,
    steps
  }
  session.phase = 'authenticated'
  session.deviceCode = null
  log('[auth] preauth OK, chain titleId=', titleId)
}

function startPreauth () {
  if (preauthPromise) return { ok: true, already: true, phase: session.phase }
  session.phase = 'connecting'
  session.deviceCode = null
  session.lastError = null
  session.authCheck = null
  const authflow = makeAuthflow()
  preauthPromise = runAuthSteps(authflow, MC_VERSION)
    .then(({ chain, token, steps }) => recordAuthResult({ chain, token }, steps))
    .catch((e) => {
      session.authCheck = { ok: false, at: Date.now(), step: e.step || null, error: String(e && e.message || e), steps: e.steps || [] }
      session.lastError = session.authCheck.error
      session.phase = 'error'
      log('[auth] preauth failed:', session.lastError)
    })
    .finally(() => { preauthPromise = null })
  return { ok: true, phase: session.phase, authTitle: AUTH_TITLE }
}

// Diagnostic variant runner: try flow/deviceType/deviceVersion combos
// without redeploying. Body: { flow, deviceType, deviceVersion, version,
// clearXbl: ['deviceToken','titleToken',...], clearCaches: ['mcs','pfb'] }.
// Result lands in session.authDiag (GET /auth/status).
function startAuthDiag (opts = {}) {
  if (preauthPromise) return { ok: true, already: true, phase: session.phase }
  // SISU flow reads its MSA token from the 'sisu' cache slot while live
  // flow uses 'live'; the token format is identical, so seed one from
  // the other to avoid a fresh device-code approval.
  if (opts.seedSisuFromLive && authCache.data.live && !authCache.data.sisu) {
    authCache.data.sisu = structuredClone(authCache.data.live)
    authCache.markDirty()
  }
  const removedXbl = authCache.deleteXblKeys(opts.clearXbl || [])
  const removedCaches = (opts.clearCaches || []).filter(n => authCache.deleteCache(n))
  session.phase = 'connecting'
  session.deviceCode = null
  session.lastError = null
  session.authDiag = { running: true, at: Date.now(), opts: { flow: opts.flow || AUTH_FLOW, deviceType: opts.deviceType || AUTH_DEVICE_TYPE, deviceVersion: opts.deviceVersion || AUTH_DEVICE_VERSION, version: opts.version || MC_VERSION }, removedXbl, removedCaches }
  const authflow = makeAuthflow(opts)
  preauthPromise = runAuthSteps(authflow, opts.version || MC_VERSION)
    .then(({ chain, token, steps }) => {
      recordAuthResult({ chain, token }, steps)
      session.authDiag = { ...session.authDiag, running: false, ok: true, steps }
    })
    .catch((e) => {
      session.authDiag = { ...session.authDiag, running: false, ok: false, step: e.step || null, error: String(e && e.message || e), steps: e.steps || [] }
      session.authCheck = { ok: false, at: Date.now(), step: e.step || null, error: session.authDiag.error, steps: e.steps || [] }
      session.lastError = session.authDiag.error
      session.phase = 'error'
      log('[auth] diag failed:', session.lastError)
    })
    .finally(() => { preauthPromise = null })
  return { ok: true, phase: session.phase, authDiag: session.authDiag }
}

core.onQuit = () => disconnect('quit command')

function summarizeSession (s, index) {
  // Activity-handle shape is not fully documented; extract what we can
  // without leaking tokens (handles should not contain any).
  const out = { index }
  try {
    out.sessionName = s?.sessionRef?.name ?? null
    const related = s?.relatedInfo || {}
    out.ownerXuid = related.ownerXuid ?? related.owner ?? null
    const custom = s?.customProperties || s?.properties?.custom || {}
    out.hostName = custom.hostName ?? custom.HostName ?? null
    out.worldName = custom.worldName ?? custom.name ?? custom.Name ?? null
    out.memberCount = custom.memberCount ?? null
    out.maxMemberCount = custom.maxMemberCount ?? null
    out.keys = Object.keys(s || {})
    out.relatedKeys = Object.keys(related)
    out.customKeys = Object.keys(custom)
  } catch {}
  return out
}

function pickSession (sessions) {
  session.sessionsSeen = sessions.map(summarizeSession)
  log('[join] sessions seen:', JSON.stringify(session.sessionsSeen))
  const host = (session.hostGamertag || '').toLowerCase()
  if (host) {
    const match = sessions.find(s => JSON.stringify(s).toLowerCase().includes(host))
    if (match) {
      log('[join] matched host gamertag', session.hostGamertag)
      return match
    }
    log('[join] no session matched host gamertag', session.hostGamertag)
  }
  if (sessions.length === 1) return sessions[0]
  // Multiple candidates and no match: wait for POST /join/select {index}
  session.phase = 'picking_session'
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      session.pendingPick = null
      reject(new Error('session selection timed out (POST /join/select {index} within 180s)'))
    }, 180000)
    session.pendingPick = { resolve, reject, sessions, timer }
  })
}

// Switch title auth can 401 at /multiplayer/bedrock/authentication for an
// account with no Minecraft entitlement on Switch. Android title is the
// usual bot identity and cross-plays with a Switch host fine.
const AUTH_TITLE = process.env.MC_AUTH_TITLE === 'switch'
  ? Titles.MinecraftNintendoSwitch
  : Titles.MinecraftAndroid
// Device token type must agree with the auth title; prismarine-auth
// defaults to 'Nintendo' regardless of title.
const AUTH_DEVICE_TYPE = AUTH_TITLE === Titles.MinecraftNintendoSwitch ? 'Nintendo' : 'Android'
// Real Android clients send a device version (gophertunnel AndroidConfig:
// "13"); prismarine-auth defaults to '0.0.0', which title.auth rejects
// with an empty-body 400 for the Android title.
const AUTH_DEVICE_VERSION = process.env.MC_DEVICE_VERSION ||
  (AUTH_DEVICE_TYPE === 'Android' ? '13' : undefined)
// Android (mobile) titles cannot use the live flow: title.auth rejects
// it with an empty-body 400. Mobile clients use SISU (XAL) instead.
const AUTH_FLOW = process.env.MC_AUTH_FLOW ||
  (AUTH_DEVICE_TYPE === 'Android' ? 'sisu' : 'live')

function makeAuthflow (overrides = {}) {
  // Tokens cached under a previous title (pre-tagging caches were issued
  // under the Switch title) must not be reused: they keep presenting the
  // old title to multiplayer.minecraft.net and 401. Clearing forces a
  // fresh device-code sign-in under the current title.
  authCache.ensureTitle(AUTH_TITLE, Titles.MinecraftNintendoSwitch)
  // SISU reads its MSA token from the 'sisu' cache slot, live from
  // 'live'; same format, so seed across to avoid re-approval.
  if ((overrides.flow || AUTH_FLOW) === 'sisu' && authCache.data.live && !authCache.data.sisu) {
    authCache.data.sisu = structuredClone(authCache.data.live)
    authCache.markDirty()
  }
  return new Authflow(USERNAME, authCache.factory(), {
    flow: overrides.flow || AUTH_FLOW,
    authTitle: AUTH_TITLE,
    deviceType: overrides.deviceType || AUTH_DEVICE_TYPE,
    deviceVersion: overrides.deviceVersion || AUTH_DEVICE_VERSION
  }, (data) => {
    session.phase = 'waiting_code'
    session.deviceCode = {
      userCode: data.user_code,
      verificationUri: data.verification_uri,
      message: data.message || null,
      expiresAt: Date.now() + (Number(data.expires_in || 900) * 1000)
    }
    log('[auth] device code issued, expires in', data.expires_in, 's')
  })
}

function startJoin (hostGamertag) {
  if (client && ['waiting_code', 'picking_session', 'connecting', 'spawned'].includes(session.phase)) {
    return { ok: true, already: true, phase: session.phase }
  }
  session.hostGamertag = hostGamertag || DEFAULT_HOST
  session.phase = 'connecting'
  session.deviceCode = null
  session.sessionsSeen = null
  session.lastError = null
  session.startedAt = Date.now()
  session.spawnedAt = null

  const authflow = makeAuthflow()

  log('[join] creating client as', USERNAME, 'host=', session.hostGamertag, 'cachedTokens=', authCache.hasTokens())
  client = bedrock.createClient({
    username: USERNAME,
    version: MC_VERSION,
    authflow,
    authTitle: AUTH_TITLE,
    deviceType: AUTH_DEVICE_TYPE,
    deviceVersion: AUTH_DEVICE_VERSION,
    raknetBackend: 'jsp-raknet',
    skipPing: true,
    world: { pickSession }
  })
  core.attach(client)

  client.on('spawn', () => {
    session.phase = 'spawned'
    session.spawnedAt = Date.now()
    session.deviceCode = null
    setTimeout(() => { try { core.sendChat('こんにちは！Museだよ✨') } catch {} }, 1000)
    // Persist refreshed tokens right away if sync is configured.
    if (authCache.dirty) authCache.saveToSyncUrl()
  })
  client.on('kick', (p) => {
    log('[bot] KICK', JSON.stringify(p))
    session.lastError = 'kicked: ' + JSON.stringify(p).slice(0, 300)
  })
  client.on('error', (e) => {
    log('[bot] ERROR', e && e.message)
    session.lastError = String(e && e.message || e)
    if (session.phase !== 'spawned') session.phase = 'error'
  })
  client.on('close', () => {
    log('[bot] close')
    if (session.phase === 'spawned' || session.phase === 'connecting') session.phase = 'disconnected'
    core.detach()
    client = null
  })
  return { ok: true, phase: session.phase, hostGamertag: session.hostGamertag }
}


// Join a BDS by address (e.g. Aternos Bedrock name.aternos.me:19132).
// mode offline = self-signed identity (needs online-mode=false on the
// server); mode online = Microsoft auth (needs entitlement).
function startServerJoin (body = {}) {
  const host = String(body.host || '').trim()
  const port = Number(body.port || 19132)
  const mode = body.mode === 'online' ? 'online' : 'offline'
  if (!/^[A-Za-z0-9.-]+$/.test(host)) return { ok: false, error: 'host required (hostname or IP)' }
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, error: 'bad port' }
  if (client) disconnect('switching to server join')
  session.serverTarget = { host, port, mode }
  session.phase = 'connecting'
  session.deviceCode = null
  session.lastError = null
  session.signalling = null
  session.startedAt = Date.now()
  session.spawnedAt = null
  log('[join-server] connecting', host + ':' + port, 'mode=' + mode, 'as', USERNAME)
  client = createServerClient(bedrock, {
    host, port, username: USERNAME, version: MC_VERSION, mode, log,
    authflow: mode === 'online' ? makeAuthflow() : undefined,
    authTitle: AUTH_TITLE, deviceType: AUTH_DEVICE_TYPE, deviceVersion: AUTH_DEVICE_VERSION,
    onSignal: (r) => { session.signalling = { ...r, at: Date.now() } }
  })
  core.attach(client)
  client.on('spawn', () => {
    session.phase = 'spawned'
    session.spawnedAt = Date.now()
    setTimeout(() => { try { core.sendChat('こんにちは！Museだよ✨') } catch {} }, 1000)
  })
  client.on('kick', (p) => {
    log('[bot] KICK', JSON.stringify(p))
    session.lastError = 'kicked: ' + JSON.stringify(p).slice(0, 300)
  })
  client.on('error', (e) => {
    log('[bot] ERROR', e && e.message)
    session.lastError = String(e && e.message || e)
    if (session.phase !== 'spawned') session.phase = 'error'
  })
  client.on('close', () => {
    log('[bot] close')
    if (session.phase === 'spawned' || session.phase === 'connecting') session.phase = 'disconnected'
    core.detach()
    client = null
  })
  return { ok: true, phase: session.phase, serverTarget: session.serverTarget }
}

function disconnect (reason) {
  log('[join] disconnect:', reason)
  if (session.pendingPick) {
    clearTimeout(session.pendingPick.timer)
    session.pendingPick.reject(new Error('disconnected while picking session'))
    session.pendingPick = null
  }
  try { client && client.close() } catch {}
  client = null
  core.detach()
  session.phase = 'disconnected'
  session.deviceCode = null
  return { ok: true, phase: session.phase }
}

// --- Outbound UDP self-test (STUN binding request) -------------------------
function udpTest (host = 'stun.l.google.com', port = 19302, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const started = Date.now()
    dns.lookup(host, (dnsErr, address) => {
      if (dnsErr) return resolve({ ok: false, stage: 'dns', error: dnsErr.code || dnsErr.message })
      const socket = dgram.createSocket('udp4')
      const txId = crypto.randomBytes(12)
      const req = Buffer.alloc(20)
      req.writeUInt16BE(0x0001, 0) // Binding Request
      req.writeUInt16BE(0, 2)
      req.writeUInt32BE(0x2112a442, 4)
      txId.copy(req, 8)
      let done = false
      const finish = (result) => {
        if (done) return
        done = true
        try { socket.close() } catch {}
        resolve({ ...result, host, address, port, ms: Date.now() - started })
      }
      const timer = setTimeout(() => finish({ ok: false, stage: 'timeout', error: `no STUN response in ${timeoutMs}ms (outbound UDP likely blocked/filtered)` }), timeoutMs)
      socket.on('error', (e) => { clearTimeout(timer); finish({ ok: false, stage: 'socket', error: e.code || e.message }) })
      socket.on('message', (msg) => {
        clearTimeout(timer)
        let mapped = null
        try {
          let off = 20
          while (off + 4 <= msg.length) {
            const type = msg.readUInt16BE(off)
            const len = msg.readUInt16BE(off + 2)
            const val = msg.subarray(off + 4, off + 4 + len)
            if ((type === 0x0020 || type === 0x0001) && val.length >= 8) {
              let p = val.readUInt16BE(2)
              const ip = [val[4], val[5], val[6], val[7]]
              if (type === 0x0020) { // XOR-MAPPED-ADDRESS
                p ^= 0x2112
                const cookie = [0x21, 0x12, 0xa4, 0x42]
                for (let i = 0; i < 4; i++) ip[i] ^= cookie[i]
              }
              mapped = `${ip.join('.')}:${p}`
            }
            off += 4 + len + ((4 - (len % 4)) % 4)
          }
        } catch {}
        finish({ ok: true, stage: 'stun-response', mappedAddress: mapped })
      })
      socket.send(req, port, address, (e) => {
        if (e) { clearTimeout(timer); finish({ ok: false, stage: 'send', error: e.code || e.message }) }
      })
    })
  })
}

// --- HTTP control endpoint --------------------------------------------------
function tokenOk (req) {
  if (!CONTROL_TOKEN) return false
  const header = req.headers.authorization || ''
  const given = header.startsWith('Bearer ') ? header.slice(7) : (req.headers['x-control-token'] || '')
  const a = Buffer.from(String(given))
  const b = Buffer.from(CONTROL_TOKEN)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function sendJson (res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(obj))
}

function readBody (req) {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', c => { body += c; if (body.length > 65536) req.destroy() })
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}) } catch { resolve({ command: body }) }
    })
  })
}

function publicStatus () {
  return {
    ok: true,
    service: 'muse-minecraft-bot',
    phase: session.phase,
    username: USERNAME,
    hostGamertag: session.hostGamertag,
    serverTarget: session.serverTarget,
    signalling: session.signalling,
    joinDiag: getJoinDiag(),
    spawned: core.state.spawned,
    authTitle: AUTH_TITLE,
    authDeviceType: AUTH_DEVICE_TYPE,
    authDeviceVersion: AUTH_DEVICE_VERSION || null,
    authFlow: AUTH_FLOW,
    cacheTitle: authCache.cacheTitle(),
    hasCachedTokens: authCache.hasTokens(),
    cacheSeededFrom: authCache.seededFrom,
    cacheDirty: authCache.dirty,
    udpTest: session.udpTest,
    javaPhase: javaBot.phase,
    javaTarget: javaBot.target,
    activeBot: javaBot.spawned ? 'java' : (core.state.spawned ? 'bedrock' : null),
    uptimeSec: Math.floor(process.uptime())
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const path = url.pathname

  // Public health check (also wakes a sleeping free service). No secrets.
  if (req.method === 'GET' && (path === '/' || path === '/health')) {
    return sendJson(res, 200, { ok: true, service: 'muse-minecraft-bot', phase: session.phase })
  }

  if (!CONTROL_TOKEN) {
    return sendJson(res, 503, { ok: false, error: 'CONTROL_TOKEN env var is not set; refusing all control requests' })
  }
  if (!tokenOk(req)) {
    return sendJson(res, 401, { ok: false, error: 'unauthorized' })
  }

  try {
    if (req.method === 'GET' && (path === '/vision.png' || path === '/vision')) {
      // Latest rendered view frame (~10fps, in memory only, overwritten).
      if (!javaBot.vision) return sendJson(res, 404, { ok: false, error: 'no vision frame yet (bot not spawned?)' })
      if (path === '/vision' || url.searchParams.get('format') === 'json') {
        return sendJson(res, 200, { ok: true, fps: javaBot.visionFps, pngBytes: javaBot.vision.png.length, ...javaBot.vision.meta })
      }
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' })
      return res.end(javaBot.vision.png)
    }
    if (req.method === 'GET' && path === '/status') {
      return sendJson(res, 200, { ...publicStatus(), bot: core.status(), java: javaBot.status(), lastError: session.lastError, sessionsSeen: session.sessionsSeen })
    }
    if (req.method === 'POST' && path === '/command') {
      const body = await readBody(req)
      // Route to whichever bot is spawned (Java preferred when both are
      // up); body.target ('java' | 'bedrock') forces a side.
      const useJava = body.target === 'java' || (body.target !== 'bedrock' && (javaBot.spawned || javaBot.phase === 'connecting'))
      const result = useJava ? await javaBot.handleCommand(body.command ?? '') : core.handleCommand(body.command ?? '')
      return sendJson(res, 200, { ok: true, result, bot: useJava ? 'java' : 'bedrock', phase: session.phase, javaPhase: javaBot.phase })
    }
    if (req.method === 'POST' && path === '/join-java') {
      // Join a Java server (Aternos Paper + Geyser/Floodgate, Cracked)
      // via mineflayer offline auth over TCP. Body: {host, port?,
      // username?, version?}. Port defaults to 25565 (Aternos Java).
      const body = await readBody(req)
      const host = String(body.host || '').trim()
      const port = Number(body.port || 25565)
      if (!/^[A-Za-z0-9.-]+$/.test(host)) return sendJson(res, 400, { ok: false, error: 'host required (hostname or IP)' })
      if (!Number.isInteger(port) || port < 1 || port > 65535) return sendJson(res, 400, { ok: false, error: 'bad port' })
      const result = javaBot.connect({ host, port, username: body.username, version: body.version })
      return sendJson(res, 200, { ok: true, ...result })
    }
    if (req.method === 'POST' && path === '/probe-java') {
      const body = await readBody(req)
      const host = String(body.host || '').trim()
      const port = Number(body.port || 25565)
      if (!/^[A-Za-z0-9.-]+$/.test(host)) return sendJson(res, 400, { ok: false, error: 'host required' })
      return sendJson(res, 200, { ok: true, host, port, probe: await probeJava(host, port) })
    }
    if (req.method === 'POST' && path === '/disconnect-java') {
      return sendJson(res, 200, javaBot.disconnect('http request'))
    }
    if (req.method === 'POST' && (path === '/auth/start' || path === '/join')) {
      const body = await readBody(req)
      return sendJson(res, 200, startJoin(body.hostGamertag))
    }
    if (req.method === 'GET' && path === '/auth/status') {
      return sendJson(res, 200, {
        ok: true,
        phase: session.phase,
        deviceCode: session.deviceCode,
        sessionsSeen: session.sessionsSeen,
        lastError: session.lastError,
        authTitle: AUTH_TITLE,
        cacheTitle: authCache.cacheTitle(),
        authCheck: session.authCheck,
        authDiag: session.authDiag,
        authFlow: AUTH_FLOW,
        authDeviceType: AUTH_DEVICE_TYPE,
        authDeviceVersion: AUTH_DEVICE_VERSION || null,
        hasCachedTokens: authCache.hasTokens(),
        cacheDirty: authCache.dirty,
        spawnedAt: session.spawnedAt
      })
    }
    if (req.method === 'POST' && path === '/join/select') {
      const body = await readBody(req)
      if (!session.pendingPick) return sendJson(res, 409, { ok: false, error: 'no session selection pending', sessionsSeen: session.sessionsSeen })
      const idx = Number(body.index)
      const picked = session.pendingPick.sessions[idx]
      if (!picked) return sendJson(res, 400, { ok: false, error: 'bad index', sessionsSeen: session.sessionsSeen })
      clearTimeout(session.pendingPick.timer)
      const resolve = session.pendingPick.resolve
      session.pendingPick = null
      session.phase = 'connecting'
      resolve(picked)
      return sendJson(res, 200, { ok: true, picked: idx })
    }
    if (req.method === 'POST' && path === '/join-server') {
      const body = await readBody(req)
      const result = startServerJoin(body)
      return sendJson(res, result.ok ? 200 : 400, result)
    }
    if (req.method === 'POST' && path === '/probe-server') {
      const body = await readBody(req)
      const host = String(body.host || '').trim()
      const port = Number(body.port || 19132)
      if (!/^[A-Za-z0-9.-]+$/.test(host)) return sendJson(res, 400, { ok: false, error: 'host required' })
      try {
        return sendJson(res, 200, { ok: true, host, port, probe: await probeServer(host, port) })
      } catch (e) {
        return sendJson(res, 200, { ok: false, host, port, error: String(e && e.message || e) })
      }
    }
    if (req.method === 'POST' && path === '/udp-ping') {
      const body = await readBody(req)
      const host = String(body.host || '').trim()
      const port = Number(body.port || 19132)
      if (!/^[A-Za-z0-9.-]+$/.test(host)) return sendJson(res, 400, { ok: false, error: 'host required' })
      return sendJson(res, 200, { ok: true, host, port, udpPing: await udpPing(host, port) })
    }
    if (req.method === 'POST' && path === '/disconnect') {
      javaBot.disconnect('http request')
      return sendJson(res, 200, disconnect('http request'))
    }
    if (req.method === 'POST' && path === '/auth/reset') {
      // Discard all cached tokens (e.g. issued under the wrong title or a
      // stale account state). Next /join issues a fresh device code.
      disconnect('auth reset')
      authCache.clear(AUTH_TITLE)
      session.phase = 'idle'
      session.lastError = null
      session.sessionsSeen = null
      log('[auth] cache cleared via /auth/reset, title=', AUTH_TITLE)
      return sendJson(res, 200, { ok: true, authTitle: AUTH_TITLE, hasCachedTokens: authCache.hasTokens() })
    }
    if (req.method === 'POST' && path === '/auth/preauth') {
      // Authenticate + fetch Bedrock login chain without joining a world.
      // Issues a device code if needed (GET /auth/status); result lands in
      // authCheck. Verifies the 401-prone multiplayer auth in isolation.
      return sendJson(res, 200, startPreauth())
    }
    if (req.method === 'POST' && path === '/auth/diag') {
      const body = await readBody(req)
      return sendJson(res, 200, startAuthDiag(body))
    }
    if (req.method === 'POST' && path === '/auth/reauth') {
      // Reset + preauth: fresh device code under the current title
      // (read it from GET /auth/status) for the user to approve.
      disconnect('auth reauth')
      authCache.clear(AUTH_TITLE)
      session.phase = 'idle'
      log('[auth] reauth: cache cleared, starting preauth for fresh device code')
      return sendJson(res, 200, startPreauth())
    }
    if (req.method === 'POST' && path === '/udp-test') {
      session.udpTest = await udpTest()
      log('[udp-test]', JSON.stringify(session.udpTest))
      return sendJson(res, 200, { ok: true, udpTest: session.udpTest })
    }
    if (req.method === 'POST' && path === '/friend/add') {
      const body = await readBody(req)
      const gamertag = body.gamertag || DEFAULT_HOST
      if (!authCache.hasTokens()) {
        return sendJson(res, 409, { ok: false, error: 'no cached tokens; run /join device-code auth first' })
      }
      const friendClient = createFriendClient({ authflow: makeAuthflow(), log })
      const result = await friendClient.addFriend(gamertag)
      let status = null
      try { status = await friendClient.status(gamertag) } catch (e) { status = { error: String(e.message || e) } }
      return sendJson(res, 200, { ok: result.ok, ...result, status })
    }
    if (req.method === 'GET' && path === '/friend/status') {
      const gamertag = url.searchParams.get('gamertag') || DEFAULT_HOST
      if (!authCache.hasTokens()) {
        return sendJson(res, 409, { ok: false, error: 'no cached tokens; run /join device-code auth first' })
      }
      const friendClient = createFriendClient({ authflow: makeAuthflow(), log })
      const status = await friendClient.status(gamertag)
      return sendJson(res, 200, { ok: true, gamertag, ...status })
    }
    if (req.method === 'GET' && path === '/sessions/debug') {
      const gamertag = url.searchParams.get('gamertag') || DEFAULT_HOST
      if (!authCache.hasTokens()) {
        return sendJson(res, 409, { ok: false, error: 'no cached tokens; run /join device-code auth first' })
      }
      const authflow = makeAuthflow()
      let hostXuid = null
      try {
        hostXuid = (await createFriendClient({ authflow, log }).lookupXuid(gamertag)).xuid
      } catch (e) { log('[sessions] host lookup failed', e.message) }
      const result = await createSessionClient({ authflow, log }).debug(hostXuid)
      return sendJson(res, 200, { ok: true, gamertag, ...result })
    }
    if (req.method === 'POST' && path === '/sessions/query') {
      // Raw handles/query passthrough for debugging (CONTROL_TOKEN only).
      if (!authCache.hasTokens()) {
        return sendJson(res, 409, { ok: false, error: 'no cached tokens' })
      }
      const body = await readBody(req)
      const client = createSessionClient({ authflow: makeAuthflow(), log })
      if (body.sessionName) {
        return sendJson(res, 200, { ok: true, session: await client.getSession(body.sessionName) })
      }
      const result = await client.queryHandles(body.label || 'raw', body.queryBody || {}, body.query || '')
      return sendJson(res, 200, { ok: true, ...result })
    }
    if (req.method === 'POST' && path === '/presence') {
      if (!authCache.hasTokens()) {
        return sendJson(res, 409, { ok: false, error: 'no cached tokens; run /join device-code auth first' })
      }
      const result = await createSessionClient({ authflow: makeAuthflow(), log }).publishPresence()
      return sendJson(res, 200, { ok: result.ok, ...result })
    }
    if (req.method === 'POST' && path === '/auth/cache/import') {
      // Restore an exported cache blob into memory (secret; CONTROL_TOKEN only).
      // Needed after a redeploy wipes the in-memory cache on Render free tier.
      const body = await readBody(req)
      if (!body.AUTH_CACHE_B64) return sendJson(res, 400, { ok: false, error: 'AUTH_CACHE_B64 required' })
      try {
        authCache.data = JSON.parse(Buffer.from(body.AUTH_CACHE_B64, 'base64').toString('utf8'))
      } catch (e) {
        return sendJson(res, 400, { ok: false, error: 'failed to parse AUTH_CACHE_B64: ' + e.message })
      }
      authCache.seededFrom = 'import'
      authCache.markDirty()
      log('[auth-cache] imported via HTTP, caches:', Object.keys(authCache.data).join(','))
      return sendJson(res, 200, { ok: true, hasCachedTokens: authCache.hasTokens() })
    }
    if (req.method === 'GET' && path === '/auth/cache/export') {
      // Contains refresh tokens. Only reachable with CONTROL_TOKEN.
      // Paste the value into Render env AUTH_CACHE_B64 so the next boot
      // skips device-code approval. Never commit it to Git.
      return sendJson(res, 200, {
        ok: true,
        warning: 'secret: contains refresh tokens. Put in Render env AUTH_CACHE_B64 only.',
        AUTH_CACHE_B64: authCache.exportB64()
      })
    }
    return sendJson(res, 404, { ok: false, error: 'not found' })
  } catch (e) {
    log('[http] error', e && e.stack || e)
    return sendJson(res, 500, { ok: false, error: String(e && e.message || e) })
  }
})

server.listen(PORT, '0.0.0.0', async () => {
  log(`[control] listening on 0.0.0.0:${PORT} username=${USERNAME} host=${DEFAULT_HOST} tokenSet=${Boolean(CONTROL_TOKEN)}`)
  await authCache.loadFromSyncUrl()
  session.udpTest = await udpTest()
  log('[udp-test] boot:', JSON.stringify(session.udpTest))
  if (process.env.AUTO_JOIN === '1') startJoin()
})

process.on('SIGTERM', () => { disconnect('SIGTERM'); server.close(); setTimeout(() => process.exit(0), 300) })
process.on('SIGINT', () => { disconnect('SIGINT'); server.close(); setTimeout(() => process.exit(0), 300) })

// Never die on a stray async error from the bot libraries.
process.on('uncaughtException', (e) => { try { log('[fatal-guard] uncaughtException', e && e.stack || e) } catch {} })
process.on('unhandledRejection', (e) => { try { log('[fatal-guard] unhandledRejection', e && e.stack || e) } catch {} })
