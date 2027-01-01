'use strict'
// In-memory auth token cache for prismarine-auth.
//
// Why: Render free web services have an ephemeral filesystem — files are lost
// on spin-down / restart / redeploy, and persistent disks are paid-only.
// prismarine-auth accepts a cache *function* instead of a folder path
// (MicrosoftAuthFlow.initTokenManagers), so we keep tokens in memory, seed
// them from an environment variable at boot, and can export/sync them back
// out so the next boot does not need a fresh device-code approval.
//
// The exported blob contains refresh tokens. Treat it like a password:
// only ever put it in Render environment variables, never in Git.

const CACHE_IDS = ['msal', 'live', 'sisu', 'xbl', 'bed', 'mca', 'mcs', 'pfb']

class AuthCacheStore {
  constructor () {
    this.data = {} // cacheName -> object
    this.dirty = false
    this.onChange = null // optional callback, debounced by caller
    this.seededFrom = null
  }

  seedFromEnv () {
    const b64 = process.env.AUTH_CACHE_B64
    const raw = process.env.AUTH_CACHE_JSON
    try {
      if (b64) {
        this.data = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))
        this.seededFrom = 'AUTH_CACHE_B64'
      } else if (raw) {
        this.data = JSON.parse(raw)
        this.seededFrom = 'AUTH_CACHE_JSON'
      }
    } catch (e) {
      console.log('[auth-cache] failed to parse seed env:', e.message)
      this.data = {}
    }
    if (this.seededFrom) {
      console.log('[auth-cache] seeded from', this.seededFrom, 'caches:', Object.keys(this.data).join(',') || '(empty)')
    }
    return this
  }

  hasTokens () {
    return Boolean(this.data.live?.token?.refresh_token || this.data.msal?.RefreshToken)
  }

  // Which Minecraft auth title (client_id) the cached tokens were issued
  // under. Tokens are title-bound: the live refresh token belongs to that
  // client_id, and the cached XSTS/title tokens embed that title. Reusing
  // them after switching MC_AUTH_TITLE (e.g. Switch -> Android) keeps
  // presenting the OLD title to multiplayer.minecraft.net, which 401s for
  // an account with no entitlement on the old platform.
  cacheTitle () {
    return this.data.__meta?.authTitle || null
  }

  // Drop every token cache and tag the (now empty) cache with `title`.
  clear (title) {
    this.data = title ? { __meta: { authTitle: title } } : {}
    this.markDirty()
  }

  // Call before building an Authflow for `title`. If the cached tokens were
  // issued under a different title, discard them so a fresh device-code
  // sign-in happens under the new title. Caches exported before title
  // tagging existed have no __meta; they were all issued under the old
  // default title, passed in as `legacyTitle`.
  // Returns true if the cache was cleared.
  ensureTitle (title, legacyTitle) {
    const cached = this.cacheTitle()
    if (cached === title) return false
    if (!cached && !this.hasTokens() && !this.data.xbl) {
      this.data.__meta = { authTitle: title }
      return false
    }
    const issuedUnder = cached || legacyTitle
    if (issuedUnder === title) {
      this.data.__meta = { authTitle: title }
      this.markDirty()
      return false
    }
    console.log('[auth-cache] tokens were issued under title', issuedUnder,
      'but current title is', title, '- clearing cache for fresh device-code auth')
    this.clear(title)
    return true
  }

  // Drop individual xbl sub-tokens (e.g. a deviceToken minted with a
  // wrong deviceType/deviceVersion) without losing the live refresh
  // token, so no new device-code approval is needed.
  deleteXblKeys (keys) {
    if (!this.data.xbl) return []
    const removed = []
    for (const k of keys || []) {
      if (k in this.data.xbl) { delete this.data.xbl[k]; removed.push(k) }
    }
    if (removed.length) this.markDirty()
    return removed
  }

  deleteCache (name) {
    if (!CACHE_IDS.includes(name) || !(name in this.data)) return false
    delete this.data[name]
    this.markDirty()
    return true
  }

  exportB64 () {
    return Buffer.from(JSON.stringify(this.data), 'utf8').toString('base64')
  }

  // Returns the cache factory prismarine-auth expects:
  //   cache({ cacheName, username }) -> { getCached, setCached, setCachedPartial, reset }
  factory () {
    return ({ cacheName }) => {
      if (!CACHE_IDS.includes(cacheName)) {
        throw new Error(`Cannot instantiate cache for unknown ID: '${cacheName}'`)
      }
      const store = this
      return {
        async getCached () {
          if (!store.data[cacheName]) store.data[cacheName] = {}
          return store.data[cacheName]
        },
        async setCached (cached) {
          store.data[cacheName] = cached
          store.markDirty()
        },
        async setCachedPartial (cached) {
          store.data[cacheName] = { ...(store.data[cacheName] || {}), ...cached }
          store.markDirty()
        },
        async reset () {
          store.data[cacheName] = {}
          store.markDirty()
          return store.data[cacheName]
        }
      }
    }
  }

  markDirty () {
    this.dirty = true
    if (this.onChange) this.onChange()
  }

  // Optional external sync: a generic HTTPS endpoint that stores one JSON blob.
  //   GET  CACHE_SYNC_URL  -> 200 with the JSON object previously PUT (or 404)
  //   PUT  CACHE_SYNC_URL  <- JSON object (this.data)
  // Authorization: Bearer CACHE_SYNC_TOKEN (if set).
  async loadFromSyncUrl () {
    const url = process.env.CACHE_SYNC_URL
    if (!url) return false
    try {
      const res = await fetch(url, {
        headers: process.env.CACHE_SYNC_TOKEN ? { authorization: `Bearer ${process.env.CACHE_SYNC_TOKEN}` } : {},
        signal: AbortSignal.timeout(10000)
      })
      if (!res.ok) {
        console.log('[auth-cache] sync load HTTP', res.status)
        return false
      }
      const json = await res.json()
      if (json && typeof json === 'object' && Object.keys(json).length) {
        this.data = json
        this.seededFrom = 'CACHE_SYNC_URL'
        console.log('[auth-cache] loaded from CACHE_SYNC_URL, caches:', Object.keys(this.data).join(','))
        return true
      }
    } catch (e) {
      console.log('[auth-cache] sync load failed:', e.message)
    }
    return false
  }

  async saveToSyncUrl () {
    const url = process.env.CACHE_SYNC_URL
    if (!url) return false
    try {
      const res = await fetch(url, {
        method: 'PUT',
        headers: {
          'content-type': 'application/json',
          ...(process.env.CACHE_SYNC_TOKEN ? { authorization: `Bearer ${process.env.CACHE_SYNC_TOKEN}` } : {})
        },
        body: JSON.stringify(this.data),
        signal: AbortSignal.timeout(10000)
      })
      console.log('[auth-cache] sync save HTTP', res.status)
      if (res.ok) this.dirty = false
      return res.ok
    } catch (e) {
      console.log('[auth-cache] sync save failed:', e.message)
      return false
    }
  }
}

module.exports = { AuthCacheStore }
