'use strict'
// Local smoke test: syntax + identity shape + HTTP control surface.
// Does not need BDS (BDS_DIR points nowhere) and does not connect a bot
// to a real server. Run: node test-local.js
const assert = require('assert')
const { execFileSync } = require('child_process')

execFileSync(process.execPath, ['--check', 'server.js'])
execFileSync(process.execPath, ['--check', 'bot-core.js'])
console.log('syntax ok')

process.env.PORT = '18099'
process.env.BDS_DIR = '/nonexistent'
process.env.CONTROL_TOKEN = 'test-token'
// Prevent the delayed bot connect from firing during the test
const realSetTimeout = setTimeout
global.setTimeout = (fn, ms, ...a) => (ms >= 10000 ? { unref() {} } : realSetTimeout(fn, ms, ...a))
require('./server.js')
global.setTimeout = realSetTimeout

;(async () => {
  await new Promise(r => realSetTimeout(r, 500))
  const health = await (await fetch('http://127.0.0.1:18099/')).json()
  assert.strictEqual(health.ok, true)
  console.log('health ok', health)
  const unauth = await fetch('http://127.0.0.1:18099/status')
  assert.strictEqual(unauth.status, 401)
  const status = await (await fetch('http://127.0.0.1:18099/status', {
    headers: { authorization: 'Bearer test-token' }
  })).json()
  assert.strictEqual(status.ok, true)
  console.log('status ok, memoryMB=', status.memoryMB)
  console.log('ALL PASS')
  process.exit(0)
})().catch(e => { console.error(e); process.exit(1) })
