'use strict'
// Join a Bedrock Dedicated Server (BDS) by address, e.g. an Aternos
// Bedrock server (name.aternos.me:19132), instead of a friend's world.
//
// Two identity modes:
// - offline (default): self-signed NetherNet identity (iss=self).
//   Works only when the server has online-mode=false. Verified against
//   local BDS 1.26.71.1 on 2027-01-02 (SDP answer returned; no identity
//   or a JWK cpk returns error 37 IdentityNotAllowed).
// - online: Microsoft auth via the caller's authflow. Needed when the
//   server enforces online-mode=true (Aternos Bedrock appears to: its
//   Cracked toggle is documented for Java Edition only). Subject to the
//   same account-entitlement 401 wall as friend-world joins.
//
// Signalling: BDS wants HTTP POST /v1/join/<networkId> with the SDP
// offer on the server port; bedrock-protocol only ships LAN/services
// signalling, so we install signalHandler ourselves.

const crypto = require('crypto')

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
  const uuid = uuidV3(username)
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

// One pending join at a time; consumed by the next nethernet connect.
let pending = null
let installed = false
const diag = []
function noteDiag (msg) {
  diag.push({ at: Date.now(), msg: String(msg).slice(0, 300) })
  if (diag.length > 40) diag.shift()
}

function installNetherNetPatch (log = console.log) {
  if (installed) return
  installed = true
  const { Client: NetherClient, SignalStructure, SignalType } = require('nethernet')
  const origConnect = NetherClient.prototype.connect
  NetherClient.prototype.connect = function () {
    const self = this
    if (!pending) return origConnect.call(this)
    const { host, port, identity, onSignal } = pending
    pending = null
    if (identity && !this.identity) {
      this.identity = identity
      log('[join-server] attached self-signed identity')
    }
    // HTTP signalling is full-ICE (no trickle): the offer must already
    // carry every candidate, and behind Render's NAT a host candidate is
    // a private IP the server cannot reach. STUN gives a srflx candidate.
    if (!this.credentials || !this.credentials.length) {
      this.credentials = [{ urls: 'stun:stun.l.google.com:19302' }]
    }
    // Default 5s inactivity budget after the answer is tight for
    // ICE+DTLS on Render free CPU; real clients get ~20s.
    this.inactivityTimeoutMs = 20000
    this.signalHandler = async (signal) => {
      if (signal.type !== SignalType.ConnectRequest) return
      const url = `http://${host}:${port}/v1/join/${self.networkId.toString()}`
      try {
        // nethernet signals the offer as soon as setLocalDescription
        // resolves, before ICE gathering finishes, so signal.data has
        // no candidates. Wait for gathering, then send the complete
        // local description with identity re-attached.
        const rtc = self.rtcConnection
        if (rtc) {
          diag.length = 0
          noteDiag(`gathering=${rtc.iceGatheringState} ice=${rtc.iceConnectionState} conn=${rtc.connectionState}`)
          for (const ev of ['iceconnectionstatechange', 'connectionstatechange', 'icegatheringstatechange', 'signalingstatechange']) {
            rtc.addEventListener?.(ev, () => {
              noteDiag(`${ev}: gathering=${rtc.iceGatheringState} ice=${rtc.iceConnectionState} conn=${rtc.connectionState} sig=${rtc.signalingState}`)
              log('[join-server] rtc', ev, rtc.iceGatheringState, rtc.iceConnectionState, rtc.connectionState)
            })
          }
          rtc.addEventListener?.('icecandidateerror', (e) => noteDiag(`icecandidateerror ${e && (e.errorText || e.message || '')}`))
          setTimeout(async () => {
            try {
              const stats = await rtc.getStats()
              const rows = []
              stats.forEach(r => { if (/candidate-pair|local-candidate|remote-candidate|transport/.test(r.type)) rows.push(`${r.type} ${r.state || ''} ${r.nominated ?? ''} req=${r.requestsSent ?? ''} resp=${r.responsesReceived ?? ''} ${r.ip || r.address || ''}:${r.port || ''} ${r.candidateType || ''}`) })
              noteDiag('stats: ' + rows.join(' | '))
            } catch (e) { noteDiag('stats failed ' + (e && e.message)) }
          }, 12000)
        }
        if (rtc && rtc.iceGatheringState !== 'complete') {
          await Promise.race([
            new Promise(resolve => {
              const check = () => { if (rtc.iceGatheringState === 'complete') resolve() }
              rtc.addEventListener?.('icegatheringstatechange', check)
              const prev = rtc.onicegatheringstatechange
              rtc.onicegatheringstatechange = (e) => { prev?.(e); check() }
              check()
            }),
            new Promise(resolve => setTimeout(resolve, 4000))
          ])
        }
        let offer = rtc?.localDescription?.sdp || signal.data
        if (self.identity) {
          try {
            offer = require('nethernet/src/identity').attachIdentity(offer, self.identity)
          } catch (e) {
            log('[join-server] attachIdentity failed, using signal offer', e && e.message)
            offer = signal.data
          }
        }
        const candLines = s => (String(s).match(/^a=candidate:.*$/gm) || [])
        log('[join-server] offer candidates:', JSON.stringify(candLines(offer)))
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/sdp' },
          body: offer
        })
        const text = await res.text()
        log('[join-server] signalling POST', url, '->', res.status, JSON.stringify(text.slice(0, 60)))
        log('[join-server] answer candidates:', JSON.stringify(candLines(text)))
        if (onSignal) onSignal({ status: res.status, body: text.slice(0, 120), offerCandidates: candLines(offer), answerCandidates: candLines(text) })
        if (text.startsWith('v=')) {
          self.handleSignal(new SignalStructure(SignalType.ConnectResponse, signal.connectionId, text, self.serverNetworkId))
        } else {
          self.handleSignal(new SignalStructure(SignalType.ConnectError, signal.connectionId, text.trim() || '0', self.serverNetworkId))
        }
      } catch (e) {
        log('[join-server] signalling fetch failed', e && e.message)
        if (onSignal) onSignal({ status: 0, body: String(e && e.message || e) })
        self.handleSignal(new SignalStructure(SignalType.ConnectError, signal.connectionId, '0', self.serverNetworkId))
      }
    }
    return origConnect.call(this)
  }
}

// Probe signalling without a full join: GET /v1/join returns the
// server network id on BDS. Useful to check an Aternos server is up.
async function probeServer (host, port) {
  const res = await fetch(`http://${host}:${port}/v1/join`, { signal: AbortSignal.timeout(10000) })
  const text = await res.text()
  return { status: res.status, body: text.slice(0, 200) }
}

function createServerClient (bedrock, opts) {
  const { host, port = 19132, username, version, mode = 'offline', authflow, authTitle, deviceType, deviceVersion, log, onSignal } = opts
  installNetherNetPatch(log)
  pending = {
    host,
    port,
    identity: mode === 'offline' ? makeSelfSignedIdentity(username) : null,
    onSignal
  }
  const clientOpts = {
    host,
    port,
    username,
    version,
    transport: 'nethernet',
    raknetBackend: 'jsp-raknet',
    skipPing: true,
    // Default 9s covers ICE gathering + signalling + ICE/DTLS; too
    // tight on Render free CPU (observed 'Connect timed out').
    connectTimeout: 60000,
    nethernet: { networkId: 1n, signalling: 'lan' }
  }
  if (mode === 'offline') {
    clientOpts.offline = true
  } else {
    clientOpts.authflow = authflow
    clientOpts.authTitle = authTitle
    clientOpts.deviceType = deviceType
    clientOpts.deviceVersion = deviceVersion
  }
  return bedrock.createClient(clientOpts)
}

module.exports = { makeSelfSignedIdentity, uuidV3, installNetherNetPatch, probeServer, createServerClient, getJoinDiag: () => diag }
