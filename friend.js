'use strict'
// Xbox Live friend/follow helpers for the bot account.
//
// Why: joining a friend's Switch world via session discovery only works
// when the Xbox friendship is mutual. The host added the bot, but the bot
// never added the host back, so no sessions were visible and the bot did
// not appear in the host's invite list. These helpers let the bot account
// follow / friend-add the host using the same prismarine-auth token cache
// as the Minecraft join flow.
//
// API shape (Xbox Live Social / Profile services):
//   GET  profile.xboxlive.com/users/gt(<gamertag>)/profile/settings
//        -> profileUsers[0].id is the XUID (contract version 2)
//   PUT  social.xboxlive.com/users/me/people/friends/v2/xuid(<xuid>)
//        -> create/accept mutual friendship (contract version 3)
//   PUT  social.xboxlive.com/users/me/people/xuid(<xuid>)
//        -> one-way follow (contract version 3)
//   GET  peoplehub.xboxlive.com/users/me/people/social
//        -> people list with isFollowingCaller / isFollowedByCaller
// Authorization: XBL3.0 x=<userHash>;<XSTS token>  (never logged)

async function xboxHeaders (authflow, contractVersion) {
  const { userHash, XSTSToken, userXUID } = await authflow.getXboxToken()
  if (!userHash || !XSTSToken) throw new Error('getXboxToken returned no userHash/XSTSToken')
  return {
    userXUID: userXUID || null,
    headers: {
      authorization: `XBL3.0 x=${userHash};${XSTSToken}`,
      'x-xbl-contract-version': String(contractVersion),
      accept: 'application/json',
      'accept-language': 'ja-JP',
      'cache-control': 'no-cache'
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

function createFriendClient ({ authflow, fetchImpl = fetch, log = () => {} }) {
  async function lookupXuid (gamertag) {
    const { headers } = await xboxHeaders(authflow, 2)
    const url = `https://profile.xboxlive.com/users/gt(${encodeURIComponent(gamertag)})/profile/settings?settings=Gamertag`
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(20000) })
    const body = await readBodySafe(res)
    if (!res.ok) {
      throw new Error(`profile lookup HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`)
    }
    const user = body?.profileUsers?.[0]
    const xuid = user?.id ? String(user.id) : null
    if (!xuid) throw new Error(`profile lookup: no XUID in response for ${gamertag}`)
    const foundGamertag = user.settings?.find(s => s.id === 'Gamertag')?.value || gamertag
    return { xuid, gamertag: foundGamertag }
  }

  async function putRelationship (path) {
    const { headers } = await xboxHeaders(authflow, 3)
    const res = await fetchImpl(`https://social.xboxlive.com${path}`, {
      method: 'PUT',
      headers,
      signal: AbortSignal.timeout(20000)
    })
    const body = await readBodySafe(res)
    return { status: res.status, ok: res.status === 200 || res.status === 201 || res.status === 204, body: typeof body === 'string' ? body : undefined }
  }

  async function addFriend (gamertag) {
    const { xuid, gamertag: found } = await lookupXuid(gamertag)
    log('[friend] lookup', gamertag, '-> xuid found')
    // Mutual friendship first (accepts a pending request from the host),
    // then the legacy one-way follow so session visibility works either way.
    const friend = await putRelationship(`/users/me/people/friends/v2/xuid(${xuid})`)
    log('[friend] friends/v2 PUT status', friend.status)
    const follow = await putRelationship(`/users/me/people/xuid(${xuid})`)
    log('[friend] follow PUT status', follow.status)
    return { gamertag: found, xuid, friend, follow, ok: friend.ok || follow.ok }
  }

  async function status (gamertag) {
    const { headers, userXUID } = await xboxHeaders(authflow, 3)
    const res = await fetchImpl('https://peoplehub.xboxlive.com/users/me/people/social', {
      headers,
      signal: AbortSignal.timeout(20000)
    })
    const body = await readBodySafe(res)
    if (!res.ok) {
      throw new Error(`peoplehub social HTTP ${res.status}: ${JSON.stringify(body).slice(0, 200)}`)
    }
    const people = Array.isArray(body?.people) ? body.people : []
    const target = people.find(p =>
      (p.gamertag && gamertag && p.gamertag.toLowerCase() === gamertag.toLowerCase()))
    return {
      myXuid: userXUID,
      totalPeople: body?.totalCount ?? people.length,
      target: target
        ? {
            gamertag: target.gamertag,
            xuid: target.xuid ? String(target.xuid) : null,
            isFollowingCaller: Boolean(target.isFollowingCaller),
            isFollowedByCaller: Boolean(target.isFollowedByCaller),
            isFriend: Boolean(target.isFollowingCaller && target.isFollowedByCaller)
          }
        : null,
      people: people.map(p => ({
        gamertag: p.gamertag,
        isFollowingCaller: Boolean(p.isFollowingCaller),
        isFollowedByCaller: Boolean(p.isFollowedByCaller)
      }))
    }
  }

  return { lookupXuid, addFriend, status }
}

module.exports = { createFriendClient }
