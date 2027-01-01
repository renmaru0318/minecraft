'use strict'
// Xbox MPSD session discovery debug + presence helpers.
//
// bedrock-protocol's world join does exactly one query:
//   POST sessiondirectory.xboxlive.com/handles/query?include=relatedInfo,customProperties
//   { type:'activity', scid:<Minecraft scid>,
//     owners:{ people:{ moniker:'people', monikerXuid:<bot xuid> } } }
// and throws "Couldn't find any sessions..." when results is empty.
// This module runs that query plus variants (favorites moniker, host as
// monikerXuid, no scid filter, ?xuid=<host>, invite handles) and reads /
// publishes Xbox presence, so we can tell *why* the host world is invisible:
// world not open, joinability/broadcast setting, privacy, or presence.
// Token values are never returned or logged.

const MC_SCID = '4fc10100-5f7a-4470-899b-280835760c07'

async function xboxHeaders (authflow, contractVersion) {
  const { userHash, XSTSToken, userXUID } = await authflow.getXboxToken('http://xboxlive.com')
  if (!userHash || !XSTSToken) throw new Error('getXboxToken returned no userHash/XSTSToken')
  return {
    userXUID: userXUID ? String(userXUID) : null,
    headers: {
      authorization: `XBL3.0 x=${userHash};${XSTSToken}`,
      'x-xbl-contract-version': String(contractVersion),
      'content-type': 'application/json',
      accept: 'application/json',
      'accept-language': 'en-US'
    }
  }
}

async function readBodySafe (res) {
  try {
    const text = await res.text()
    if (!text) return null
    try { return JSON.parse(text) } catch { return text.slice(0, 300) }
  } catch { return null }
}

function summarizeHandle (h) {
  const custom = h?.customProperties || {}
  const related = h?.relatedInfo || {}
  return {
    id: h?.id ?? null,
    type: h?.type ?? null,
    titleId: h?.titleId ?? null,
    ownerXuid: h?.ownerXuid ?? related.ownerXuid ?? null,
    sessionName: h?.sessionRef?.name ?? null,
    templateName: h?.sessionRef?.templateName ?? null,
    hostName: custom.hostName ?? null,
    worldName: custom.worldName ?? null,
    joinability: custom.Joinability ?? null,
    broadcastSetting: custom.BroadcastSetting ?? null,
    memberCount: custom.MemberCount ?? null,
    maxMemberCount: custom.MaxMemberCount ?? null,
    version: custom.version ?? null,
    protocol: custom.protocol ?? null,
    customKeys: Object.keys(custom),
    relatedKeys: Object.keys(related)
  }
}

function summarizePresence (body) {
  if (!body || typeof body !== 'object') return body
  const devices = Array.isArray(body.devices) ? body.devices : []
  return {
    xuid: body.xuid ?? null,
    state: body.state ?? null,
    devices: devices.map(d => ({
      type: d.type ?? null,
      titles: (d.titles || []).map(t => ({
        id: t.id ?? null,
        name: t.name ?? null,
        state: t.state ?? null,
        placement: t.placement ?? null,
        richPresence: t.activity?.richPresence ?? null
      }))
    })),
    lastSeen: body.lastSeen
      ? { deviceType: body.lastSeen.deviceType ?? null, titleName: body.lastSeen.titleName ?? null, timestamp: body.lastSeen.timestamp ?? null }
      : null
  }
}

function createSessionClient ({ authflow, fetchImpl = fetch, log = () => {} }) {
  async function queryHandles (label, body, query = '') {
    try {
      const { headers } = await xboxHeaders(authflow, 107)
      const res = await fetchImpl(
        `https://sessiondirectory.xboxlive.com/handles/query?include=relatedInfo,customProperties${query}`,
        { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) })
      const data = await readBodySafe(res)
      const results = Array.isArray(data?.results) ? data.results : null
      log('[sessions]', label, 'HTTP', res.status, 'count', results ? results.length : '-')
      return {
        label,
        status: res.status,
        count: results ? results.length : null,
        sessions: results ? results.map(summarizeHandle) : null,
        error: res.ok ? null : JSON.stringify(data).slice(0, 300)
      }
    } catch (e) {
      return { label, status: null, count: null, sessions: null, error: String(e.message || e) }
    }
  }

  async function getPresence (xuid) {
    try {
      const { headers } = await xboxHeaders(authflow, 3)
      const res = await fetchImpl(
        `https://userpresence.xboxlive.com/users/xuid(${xuid})?level=all`,
        { headers, signal: AbortSignal.timeout(20000) })
      const data = await readBodySafe(res)
      return { status: res.status, presence: res.ok ? summarizePresence(data) : null, error: res.ok ? null : JSON.stringify(data).slice(0, 300) }
    } catch (e) {
      return { status: null, presence: null, error: String(e.message || e) }
    }
  }

  async function publishPresence () {
    try {
      const { headers, userXUID } = await xboxHeaders(authflow, 3)
      if (!userXUID) return { status: null, ok: false, error: 'no userXUID from token' }
      const res = await fetchImpl(
        `https://userpresence.xboxlive.com/users/xuid(${userXUID})/devices/current/titles/current`,
        { method: 'POST', headers, body: JSON.stringify({ state: 'active' }), signal: AbortSignal.timeout(20000) })
      const data = await readBodySafe(res)
      log('[presence] publish HTTP', res.status)
      return { status: res.status, ok: res.ok, error: res.ok ? null : JSON.stringify(data).slice(0, 300) }
    } catch (e) {
      return { status: null, ok: false, error: String(e.message || e) }
    }
  }

  async function debug (hostXuid) {
    const { userXUID: myXuid } = await xboxHeaders(authflow, 107)
    const people = xuid => ({ people: { moniker: 'people', monikerXuid: xuid } })
    const queries = []
    queries.push(await queryHandles('activity/people/me (bedrock-protocol default)',
      { type: 'activity', scid: MC_SCID, owners: people(myXuid) }))
    queries.push(await queryHandles('activity/favorites/me',
      { type: 'activity', scid: MC_SCID, owners: { people: { moniker: 'favorites', monikerXuid: myXuid } } }))
    if (hostXuid) {
      queries.push(await queryHandles('activity/people/host',
        { type: 'activity', scid: MC_SCID, owners: people(hostXuid) }))
      queries.push(await queryHandles('activity/people/me?xuid=host',
        { type: 'activity', scid: MC_SCID, owners: people(myXuid) }, `&xuid=${hostXuid}`))
    }
    queries.push(await queryHandles('activity/people/me no-scid',
      { type: 'activity', owners: people(myXuid) }))
    queries.push(await queryHandles('invite/people/me',
      { type: 'invite', scid: MC_SCID, owners: people(myXuid) }))

    const presenceBefore = {
      me: myXuid ? await getPresence(myXuid) : null,
      host: hostXuid ? await getPresence(hostXuid) : null
    }
    const published = await publishPresence()
    const presenceAfter = myXuid ? await getPresence(myXuid) : null
    const afterPresence = await queryHandles('activity/people/me after-presence',
      { type: 'activity', scid: MC_SCID, owners: people(myXuid) })

    return { myXuid, hostXuid: hostXuid || null, queries, presenceBefore, published, presenceAfter, afterPresence }
  }

  async function getSession (name) {
    try {
      const { headers } = await xboxHeaders(authflow, 107)
      const url = `https://sessiondirectory.xboxlive.com/serviceconfigs/${MC_SCID}/sessionTemplates/MinecraftLobby/sessions/${encodeURIComponent(name)}`
      const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(20000) })
      const data = await readBodySafe(res)
      if (!res.ok) return { status: res.status, error: JSON.stringify(data).slice(0, 300) }
      const custom = data?.properties?.custom || {}
      const system = data?.properties?.system || {}
      return {
        status: res.status,
        system: { joinRestriction: system.joinRestriction ?? null, readRestriction: system.readRestriction ?? null, closed: system.closed ?? null },
        custom: {
          hostName: custom.hostName ?? null, worldName: custom.worldName ?? null,
          Joinability: custom.Joinability ?? null, BroadcastSetting: custom.BroadcastSetting ?? null,
          MemberCount: custom.MemberCount ?? null, MaxMemberCount: custom.MaxMemberCount ?? null,
          ownerId: custom.ownerId ?? null, version: custom.version ?? null, protocol: custom.protocol ?? null,
          supportedConnections: (custom.SupportedConnections || []).map(c => ({ type: c.ConnectionType ?? null, hasNetherNetId: Boolean(c.NetherNetId) }))
        },
        memberCount: data?.members ? Object.keys(data.members).length : null
      }
    } catch (e) {
      return { status: null, error: String(e.message || e) }
    }
  }

  return { queryHandles, getPresence, publishPresence, debug, getSession, summarizeHandle, summarizePresence }
}

// bedrock-protocol only queries *activity* handles. A Switch host who
// invited the bot creates an *invite* handle instead, and (observed live
// 2027-01-01) the host's activity handle may not be visible to the bot at
// all even with BroadcastSetting=3 / joinable_by_friends, while the invite
// handle is. Patch XboxClient.getActivityHandles to merge invite handles
// addressed to the bot, so world.pickSession sees the invited world.
function patchXboxClient (XboxClient, log = () => {}) {
  if (XboxClient.prototype.__museInvitePatch) return
  const original = XboxClient.prototype.getActivityHandles
  XboxClient.prototype.getActivityHandles = async function (xuid, options = {}) {
    const activity = await original.call(this, xuid, options)
    let invites = []
    try {
      const response = await this.request('POST',
        'https://sessiondirectory.xboxlive.com/handles/query?include=relatedInfo,customProperties',
        {
          ...options,
          data: { type: 'invite', scid: this.options.scid, invited: { xuids: [String(xuid)] } },
          contractVersion: '107'
        })
      invites = Array.isArray(response?.results) ? response.results : []
    } catch (e) {
      log('[sessions] invite handle query failed:', e.message)
    }
    log('[sessions] activity handles:', activity.length, 'invite handles:', invites.length)
    const seen = new Set(activity.map(s => s?.sessionRef?.name))
    return [...activity, ...invites.filter(s => !seen.has(s?.sessionRef?.name))]
  }
  XboxClient.prototype.__museInvitePatch = true
}

module.exports = { createSessionClient, patchXboxClient, MC_SCID }
