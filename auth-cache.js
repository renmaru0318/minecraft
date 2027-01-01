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
