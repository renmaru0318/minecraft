'use strict'
// Mock test for sessions.js — no real Xbox API calls.
const assert = require('assert')
const { createSessionClient } = require('./sessions')

const fakeAuthflow = {
  async getXboxToken () { return { userHash: 'hash', XSTSToken: 'token', userXUID: '111' } }
}

const calls = []
async function fakeFetch (url, opts = {}) {
  calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null })
  const json = (status, obj) => ({
    ok: status >= 200 && status < 300,
    status,
    async text () { return JSON.stringify(obj) }
  })
  if (url.includes('/handles/query')) {
    const body = JSON.parse(opts.body)
    if (body.type === 'invite') return json(400, { error: 'type must be activity' })
    if (body.owners.people.moniker === 'people' && body.scid) {
      return json(200, {
        results: [{
          id: 'h1', type: 'activity', titleId: '896928775', ownerXuid: '222',
          sessionRef: { name: 'sess1', templateName: 'MinecraftLobby' },
          customProperties: { hostName: 'renmaru0318', worldName: 'My World', Joinability: 'joinable_by_friends', BroadcastSetting: 3, MemberCount: 1, MaxMemberCount: 8 },
          relatedInfo: { ownerXuid: '222' }
        }]
      })
    }
    return json(200, { results: [] })
  }
  if (url.includes('userpresence') && (opts.method || 'GET') === 'POST') return json(201, {})
  if (url.includes('userpresence')) {
    return json(200, {
      xuid: '222', state: 'Online',
      devices: [{ type: 'Nintendo', titles: [{ id: 896928775, name: 'Minecraft', state: 'Active', placement: 'Full', activity: { richPresence: 'In a world' } }] }]
    })
  }
  return json(404, {})
}

;(async () => {
  const client = createSessionClient({ authflow: fakeAuthflow, fetchImpl: fakeFetch })
  const out = await client.debug('222')
  assert.strictEqual(out.myXuid, '111')
  assert.strictEqual(out.queries[0].count, 1)
  assert.strictEqual(out.queries[0].sessions[0].hostName, 'renmaru0318')
  assert.strictEqual(out.queries[0].sessions[0].broadcastSetting, 3)
  const invite = out.queries.find(q => q.label.startsWith('invite'))
  assert.strictEqual(invite.status, 400)
  assert.ok(invite.error.includes('activity'))
  assert.strictEqual(out.presenceBefore.host.presence.state, 'Online')
  assert.strictEqual(out.presenceBefore.host.presence.devices[0].titles[0].richPresence, 'In a world')
  assert.strictEqual(out.published.ok, true)
  assert.strictEqual(out.afterPresence.count, 1)
  // No token material anywhere in the output.
  assert.ok(!JSON.stringify(out).includes('token'))
  console.log('test-sessions: all PASS,', calls.length, 'mock calls')
})().catch(e => { console.error(e); process.exit(1) })

// patchXboxClient merges invite handles into activity results.
;(async () => {
  const { patchXboxClient } = require('./sessions')
  class FakeXbox {
    constructor () { this.options = { scid: 'scid1' } }
    async getActivityHandles () { return [{ sessionRef: { name: 'a' } }] }
    async request (method, url, opts) {
      assert.strictEqual(opts.data.type, 'invite')
      assert.deepStrictEqual(opts.data.invited, { xuids: ['111'] })
      return { results: [{ sessionRef: { name: 'a' } }, { sessionRef: { name: 'b' } }] }
    }
  }
  patchXboxClient(FakeXbox)
  const merged = await new FakeXbox().getActivityHandles('111')
  assert.deepStrictEqual(merged.map(s => s.sessionRef.name), ['a', 'b'])
  console.log('test-sessions patch: PASS')
})().catch(e => { console.error(e); process.exit(1) })
