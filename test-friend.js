'use strict'
// Mock test for friend.js — no real Xbox API calls, no real tokens.
const assert = require('assert')
const { createFriendClient } = require('./friend')

const calls = []
const mockAuthflow = {
  async getXboxToken () {
    return { userHash: 'FAKE_HASH', XSTSToken: 'FAKE_TOKEN', userXUID: '111' }
  }
}

function mockFetch (url, opts = {}) {
  calls.push({ url, method: opts.method || 'GET', headers: opts.headers })
  assert.ok(opts.headers.authorization.startsWith('XBL3.0 x=FAKE_HASH;'), 'XBL3.0 header shape')
  if (url.includes('profile.xboxlive.com')) {
    assert.strictEqual(opts.headers['x-xbl-contract-version'], '2')
    assert.ok(url.includes('gt(renmaru0318)'))
    return Promise.resolve({
      ok: true, status: 200,
      text: async () => JSON.stringify({ profileUsers: [{ id: '222', settings: [{ id: 'Gamertag', value: 'renmaru0318' }] }] })
    })
  }
  if (url.includes('/people/friends/v2/xuid(222)')) {
    assert.strictEqual(opts.method, 'PUT')
    assert.strictEqual(opts.headers['x-xbl-contract-version'], '3')
    return Promise.resolve({ ok: true, status: 201, text: async () => '' })
  }
  if (url.endsWith('/users/me/people/xuid(222)')) {
    assert.strictEqual(opts.method, 'PUT')
    return Promise.resolve({ ok: true, status: 204, text: async () => '' })
  }
  if (url.includes('peoplehub.xboxlive.com')) {
    return Promise.resolve({
      ok: true, status: 200,
      text: async () => JSON.stringify({
        totalCount: 1,
        people: [{ gamertag: 'renmaru0318', xuid: '222', isFollowingCaller: true, isFollowedByCaller: true }]
      })
    })
  }
  throw new Error('unexpected url ' + url)
}

async function main () {
  const client = createFriendClient({ authflow: mockAuthflow, fetchImpl: mockFetch })
  const added = await client.addFriend('renmaru0318')
  assert.strictEqual(added.ok, true)
  assert.strictEqual(added.xuid, '222')
  assert.strictEqual(added.friend.status, 201)
  assert.strictEqual(added.follow.status, 204)
  console.log('PASS addFriend (lookup + friends/v2 PUT + follow PUT)')

  const st = await client.status('renmaru0318')
  assert.strictEqual(st.target.isFriend, true)
  assert.strictEqual(st.totalPeople, 1)
  console.log('PASS status (mutual friend detected)')

  // Failure path: profile lookup 404 surfaces as error, no token leak
  const failing = createFriendClient({
    authflow: mockAuthflow,
    fetchImpl: async () => ({ ok: false, status: 404, text: async () => '{"code":404}' })
  })
  await assert.rejects(() => failing.addFriend('nobody'), /profile lookup HTTP 404/)
  console.log('PASS lookup failure surfaces cleanly')
}

main().catch(e => { console.error(e); process.exit(1) })
