'use strict'
// Unit tests for auth-title cache invalidation (no network).
// Regression: tokens issued under the Switch title were reused after
// switching MC_AUTH_TITLE to Android, so multiplayer auth kept 401ing.
const { AuthCacheStore } = require('./auth-cache')

const SWITCH = '00000000441cc96b'
const ANDROID = '0000000048183522'

let failures = 0
function check (name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (!cond) failures++
}

function legacyCache () {
  const s = new AuthCacheStore()
  s.data = {
    live: { token: { refresh_token: 'x', access_token: 'y' } },
    xbl: { titleToken: { Token: 't' } }
  }
  return s
}

// Legacy (untagged, Switch-issued) cache + Android title -> cleared
{
  const s = legacyCache()
  const cleared = s.ensureTitle(ANDROID, SWITCH)
  check('legacy Switch cache cleared for Android', cleared && !s.hasTokens() && s.cacheTitle() === ANDROID)
}

// Legacy cache + Switch title -> kept and tagged
{
  const s = legacyCache()
  const cleared = s.ensureTitle(SWITCH, SWITCH)
  check('legacy Switch cache kept for Switch', !cleared && s.hasTokens() && s.cacheTitle() === SWITCH)
}

// Tagged cache, same title -> kept
{
  const s = legacyCache()
  s.data.__meta = { authTitle: ANDROID }
  const cleared = s.ensureTitle(ANDROID, SWITCH)
  check('tagged Android cache kept for Android', !cleared && s.hasTokens())
}

// Tagged cache, different title -> cleared
{
  const s = legacyCache()
  s.data.__meta = { authTitle: ANDROID }
  const cleared = s.ensureTitle(SWITCH, SWITCH)
  check('tagged Android cache cleared for Switch', cleared && !s.hasTokens() && s.cacheTitle() === SWITCH)
}

// Empty cache -> tagged, not "cleared"
{
  const s = new AuthCacheStore()
  const cleared = s.ensureTitle(ANDROID, SWITCH)
  check('empty cache tagged Android', !cleared && s.cacheTitle() === ANDROID)
}

// clear() drops tokens and tags
{
  const s = legacyCache()
  s.clear(ANDROID)
  check('clear drops tokens', !s.hasTokens() && s.cacheTitle() === ANDROID && !s.data.xbl)
}

// Export/import round-trip preserves the title tag
{
  const s = legacyCache()
  s.data.__meta = { authTitle: ANDROID }
  const restored = new AuthCacheStore()
  restored.data = JSON.parse(Buffer.from(s.exportB64(), 'base64').toString('utf8'))
  check('export/import keeps title tag', restored.cacheTitle() === ANDROID && restored.hasTokens())
}

if (failures) { console.error(failures + ' failures'); process.exit(1) }
console.log('all auth-cache tests passed')
