'use strict'
// Java Edition bot via mineflayer (offline auth, TCP).
// Joins an Aternos Paper + Geyser/Floodgate server with online-mode=false
// (Cracked) as a plain Java client, while the user joins the same world
// from Switch Bedrock through Geyser. TCP avoids the NetherNet/ICE wall
// that blocked the Bedrock bot.
//
// Command surface mirrors bot-core.js (Bedrock) so POST /command works
// the same whichever bot is spawned:
//   jump | chat <text> | move forward/back/left/right [sec] | stop |
//   follow start/stop | look player | look <yaw> <pitch> |
//   sneak on/off | sprint on/off | swing | attack [filter] |
//   entities [filter] | combat start [filter] [lowHealth] | combat stop |
//   flee [sec] | dragon | dig | place | chop [n]/tree [n] | status | quit
// Java extras: goto <x> <y> <z> | inventory | equip <name> | eat
// Combat/attack only target hostile mobs (never players, unless attack
// is explicitly given "player" or a username).

function log (...args) { console.log(new Date().toISOString(), ...args) }

const CONTROLS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']

// Hostile mobs only: combat must never pick the user (or passive mobs).
const HOSTILE = new Set([
  'zombie', 'zombie_villager', 'husk', 'drowned', 'skeleton', 'stray',
  'bogged', 'wither_skeleton', 'creeper', 'spider', 'cave_spider',
  'enderman', 'endermite', 'silverfish', 'slime', 'magma_cube', 'witch',
  'pillager', 'vindicator', 'evoker', 'vex', 'ravager', 'illusioner',
  'phantom', 'guardian', 'elder_guardian', 'shulker', 'blaze',
  'ghast', 'piglin_brute', 'hoglin', 'zoglin', 'warden', 'breeze',
  'creaking', 'ender_dragon', 'wither'
])
function isHostile (e) { return Boolean(e && e.type !== 'player' && HOSTILE.has(e.name)) }

class JavaBot {
  constructor (username = 'Muse') {
    this.username = username
    this.bot = null
    this.phase = 'idle' // idle | connecting | spawned | disconnected | error
    this.target = null // { host, port, username, version }
    this.lastError = null
    this.spawnedAt = null
    this.follow = false
    this.followTimer = null
    this.moveTimer = null
    this.combat = null // { filter, lowHealth, startedAt, attacks }
    this.combatTimer = null
    this.lastCombatResult = null
    this.lastChatEcho = null
    this.lastChatFrom = null
    this.chatHistory = [] // [{from,message,at}] newest last, max 20
    this.systemMessages = []
    this.lastDeathAt = null
    this.onQuit = null
    this.detour = null // { side:'left'|'right', until, tries }
    this.lastMovePos = null
    this.lastMoveAt = 0
    this.diag = [] // recent connection events for /status debugging
  }

  note (msg) {
    this.diag.push({ at: Date.now(), msg: String(msg).slice(0, 300) })
    if (this.diag.length > 40) this.diag.splice(0, this.diag.length - 40)
    log('[java-diag]', msg)
  }

  connect ({ host, port = 25565, username, version } = {}) {
    if (this.bot && ['connecting', 'spawned'].includes(this.phase)) {
      return { ok: true, already: true, phase: this.phase, target: this.target }
    }
    const mineflayer = require('mineflayer')
    const name = String(username || this.username || 'Muse').slice(0, 16)
    this.target = { host, port: Number(port), username: name, version: version || null }
    this.phase = 'connecting'
    this.lastError = null
    this.spawnedAt = null
    log('[java] connecting', `${host}:${port}`, 'as', name, 'version=', version || 'auto')
    const bot = mineflayer.createBot({
      host,
      port: Number(port),
      username: name,
      auth: 'offline',
      version: version || false, // false = auto-detect from server ping
      // Keep memory low on Render free (512MB): no chat signing extras,
      // small view distance still receives nearby entities/chunks.
      viewDistance: 'tiny',
      checkTimeoutInterval: 60000
    })
    this.bot = bot
    this.diag = []
    this.note(`connecting ${host}:${port} as ${name} version=${version || 'auto'}`)
    // Raw protocol diagnostics: which packets arrive before a drop tells
    // us whether the server/proxy closed during handshake, login or
    // configuration (EPIPE alone says nothing).
    try {
      bot._client.on('packet', (data, meta) => {
        if (this.phase !== 'spawned') {
          const extra = meta.name === 'disconnect' || meta.name === 'kick_disconnect'
            ? ' ' + JSON.stringify(data).slice(0, 250) : ''
          this.note(`pkt ${meta.state}/${meta.name}${extra}`)
        }
      })
      bot._client.on('state', (s) => this.note(`state -> ${s}`))
    } catch (e) { this.note('diag hook failed: ' + e.message) }
    // Knockback fix: in 26.1 entity_velocity carries an lpVec3 already in
    // blocks/tick, but mineflayer still divides by 8000 (legacy notch
    // velocity), so knockback became ~0 and the bot never moved when hit.
    // Re-apply the raw velocity for ourselves after mineflayer's handler.
    try {
      bot._client.on('entity_velocity', (packet) => {
        if (bot.entity && packet.entityId === bot.entity.id && packet.velocity) {
          bot.entity.velocity.set(packet.velocity.x, packet.velocity.y, packet.velocity.z)
        }
      })
    } catch (e) { this.note('velocity hook failed: ' + e.message) }
    bot.once('login', () => this.note(`login ok version=${bot.version}`))

    bot.once('spawn', () => {
      this.phase = 'spawned'
      this.spawnedAt = Date.now()
      log('[java] SPAWNED at', JSON.stringify(bot.entity?.position), 'version=', bot.version)
      setTimeout(() => { try { bot.chat('こんにちは！Museだよ✨') } catch {} }, 1000)
    })
    bot.on('chat', (from, message) => {
      log('[java] chat:', from, message)
      const entry = { from, message, at: Date.now() }
      this.chatHistory.push(entry)
      if (this.chatHistory.length > 20) this.chatHistory.splice(0, this.chatHistory.length - 20)
      if (from === name) this.lastChatEcho = message
      else this.lastChatFrom = entry
    })
    bot.on('messagestr', (message) => {
      // System lines (join/leave/death etc.) for diagnosis.
      if (/joined|left|died|was slain|fell|drowned|blew up|starved/.test(message)) {
        this.systemMessages.push({ message, at: Date.now() })
        if (this.systemMessages.length > 20) this.systemMessages.shift()
        log('[java] system:', message)
      }
    })
    bot.on('death', () => {
      this.lastDeathAt = Date.now()
      log('[java] died, respawning')
      this.stopCombat('died')
      setTimeout(() => { try { bot.respawn() } catch {} }, 1000)
    })
    bot.on('kicked', (reason) => {
      const text = typeof reason === 'string' ? reason : JSON.stringify(reason)
      log('[java] KICKED', text)
      this.note('KICKED ' + String(text).slice(0, 250))
      this.lastError = 'kicked: ' + String(text).slice(0, 300)
    })
    bot.on('error', (e) => {
      log('[java] ERROR', e && e.message)
      this.note('ERROR ' + String(e && e.message || e))
      this.lastError = String(e && e.message || e)
      if (this.phase !== 'spawned') this.phase = 'error'
    })
    bot.on('end', (reason) => {
      log('[java] end', reason || '')
      this.note('end ' + String(reason || ''))
      if (this.phase === 'spawned' || this.phase === 'connecting') this.phase = 'disconnected'
      this.clearTimers()
      if (this.bot === bot) this.bot = null
    })
    return { ok: true, phase: this.phase, target: this.target }
  }

  disconnect (reason = 'disconnect') {
    log('[java] disconnect:', reason)
    this.clearTimers()
    try { this.bot && this.bot.quit() } catch {}
    this.bot = null
    this.phase = 'disconnected'
    return { ok: true, phase: this.phase }
  }

  clearTimers () {
    if (this.followTimer) { clearInterval(this.followTimer); this.followTimer = null }
    if (this.moveTimer) { clearTimeout(this.moveTimer); this.moveTimer = null }
    this.stopCombat()
    this.follow = false
  }

  get spawned () { return this.phase === 'spawned' && Boolean(this.bot) }

  setControl (name, on) {
    try { this.bot.setControlState(name, on) } catch {}
  }

  clearControls () {
    for (const c of CONTROLS) this.setControl(c, false)
  }

  entityList (filter) {
    if (!this.bot) return []
    const me = this.bot.entity
    return Object.values(this.bot.entities || {})
      .filter(e => e && e !== me && e.position)
      .filter(e => !filter || `${e.name || ''} ${e.username || ''} ${e.displayName || ''}`.toLowerCase().includes(filter.toLowerCase()))
      .map(e => ({
        id: e.id,
        type: e.name || e.type || null,
        username: e.username || null,
        position: roundPos(e.position),
        distance: me ? round1(me.position.distanceTo(e.position)) : null,
        health: e.health ?? null
      }))
      .sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9))
  }

  nearestEntity (filter, { playersOnly = false, hostileOnly = false, excludePlayers = false } = {}) {
    if (!this.bot) return null
    const me = this.bot.entity
    let best = null
    let bestDist = Infinity
    for (const e of Object.values(this.bot.entities || {})) {
      if (!e || e === me || !e.position) continue
      if (playersOnly && e.type !== 'player') continue
      if (excludePlayers && e.type === 'player') continue
      if (hostileOnly && !isHostile(e)) continue
      if (filter && !`${e.name || ''} ${e.username || ''}`.toLowerCase().includes(filter.toLowerCase())) continue
      const d = me.position.distanceTo(e.position)
      if (d < bestDist) { bestDist = d; best = e }
    }
    return best ? { entity: best, distance: bestDist } : null
  }

  // Smooth look: turn toward the point in small steps (mineflayer's
  // lookAt snaps instantly, which looked jittery when called every
  // 200ms from follow/combat). force=true only when an action needs
  // exact aim right now.
  async smoothLookAt (point, force = false) {
    if (!this.bot || !this.bot.entity) return
    const eye = this.bot.entity.position.offset(0, this.bot.entity.eyeHeight || 1.62, 0)
    const dx = point.x - eye.x
    const dy = point.y - eye.y
    const dz = point.z - eye.z
    const yaw = Math.atan2(-dx, -dz)
    const pitch = Math.atan2(dy, Math.hypot(dx, dz))
    if (force) { await this.bot.look(yaw, pitch, true); return }
    // One gentle step per call; callers run on a timer so the head
    // glides instead of snapping. Skip tiny corrections.
    let dyaw = yaw - this.bot.entity.yaw
    while (dyaw > Math.PI) dyaw -= Math.PI * 2
    while (dyaw < -Math.PI) dyaw += Math.PI * 2
    const dpitch = pitch - this.bot.entity.pitch
    if (Math.abs(dyaw) < 0.02 && Math.abs(dpitch) < 0.02) return
    const step = 0.35 // max radians per call
    const nyaw = this.bot.entity.yaw + Math.max(-step, Math.min(step, dyaw * 0.6))
    const npitch = this.bot.entity.pitch + Math.max(-step, Math.min(step, dpitch * 0.6))
    await this.bot.look(nyaw, npitch, true)
  }

  async aimAt (point) {
    // Turn the head visibly toward the target (cursor on it), pause a
    // beat, only then act -- not coordinate-only breaking.
    for (let i = 0; i < 6; i++) {
      const eye = this.bot.entity.position.offset(0, this.bot.entity.eyeHeight || 1.62, 0)
      const dx = point.x - eye.x; const dy = point.y - eye.y; const dz = point.z - eye.z
      const yaw = Math.atan2(-dx, -dz)
      let dyaw = yaw - this.bot.entity.yaw
      while (dyaw > Math.PI) dyaw -= Math.PI * 2
      while (dyaw < -Math.PI) dyaw += Math.PI * 2
      const pitch = Math.atan2(dy, Math.hypot(dx, dz))
      if (Math.abs(dyaw) < 0.03 && Math.abs(pitch - this.bot.entity.pitch) < 0.03) break
      await this.smoothLookAt(point)
      await sleep(120)
    }
    await this.smoothLookAt(point, true)
    await sleep(300)
  }

  async lookAtEntity (e, force = false) {
    const target = e.position.offset(0, (e.height || 1.8) * 0.85, 0)
    await this.smoothLookAt(target, force)
  }

  doJump () {
    this.setControl('jump', true)
    setTimeout(() => this.setControl('jump', false), 350)
    return 'jumped'
  }

  doMove (dir, seconds) {
    this.clearControls()
    this.setControl(dir, true)
    if (this.moveTimer) clearTimeout(this.moveTimer)
    this.moveTimer = setTimeout(() => this.setControl(dir, false), seconds * 1000)
    return `moving ${dir} for ${seconds}s`
  }

  // Stuck detection + detour: if we are trying to move forward but the
  // position barely changes (wall we cannot jump), strafe sideways
  // (alternating sides, widening) with jumps to find a climbable spot.
  checkStuck (moving) {
    const now = Date.now()
    const pos = this.bot.entity.position
    if (!moving) { this.lastMovePos = pos.clone(); this.lastMoveAt = now; return false }
    if (!this.lastMovePos) { this.lastMovePos = pos.clone(); this.lastMoveAt = now; return false }
    if (now - this.lastMoveAt >= 1200) {
      const moved = Math.hypot(pos.x - this.lastMovePos.x, pos.z - this.lastMovePos.z)
      this.lastMovePos = pos.clone(); this.lastMoveAt = now
      if (moved < 0.35 && this.bot.entity.onGround) {
        const tries = (this.detour?.tries || 0) + 1
        this.detour = {
          side: tries % 2 === 1 ? 'left' : 'right',
          until: now + 700 + tries * 250,
          tries
        }
        log('[java] stuck, detour', this.detour.side, 'try', tries)
        return true
      }
      if (moved >= 0.35) this.detour = null
    }
    return false
  }

  applyDetour () {
    // Returns true while a detour strafe is active.
    if (!this.detour) { this.setControl('left', false); this.setControl('right', false); return false }
    if (Date.now() > this.detour.until) {
      this.setControl('left', false); this.setControl('right', false)
      this.detour = { ...this.detour, until: 0 }
      this.detour = null
      this.lastMovePos = null // re-measure from here
      return false
    }
    this.setControl('left', this.detour.side === 'left')
    this.setControl('right', this.detour.side === 'right')
    if (this.bot.entity.onGround) this.doJump()
    return true
  }

  startFollow () {
    this.follow = true
    if (this.followTimer) clearInterval(this.followTimer)
    let tick = 0
    this.followTimer = setInterval(async () => {
      if (!this.spawned || !this.follow) return
      tick++
      const t = this.nearestEntity(null, { playersOnly: true })
      if (!t) {
        this.setControl('forward', false); this.setControl('sprint', false); this.setControl('jump', false)
        return
      }
      // Look smoothly, and only every other tick, to avoid jitter.
      if (tick % 2 === 0) { try { await this.lookAtEntity(t.entity) } catch {} }
      const d = t.distance
      this.checkStuck(d > 2.2)
      this.applyDetour()
      this.setControl('forward', d > 2.2)
      // Jump-dash (sprint + jump) is faster: use it when not too close,
      // ease off near the user so we don't overshoot / bump into them.
      const dash = d > 4
      this.setControl('sprint', dash)
      if (d > 2.2 && this.bot.entity.onGround) {
        // Hop while moving (also clears 1-block steps); near the user
        // only hop for an actual block in front.
        const front = this.bot.blockAtCursor(1.2)
        if (dash || front) this.doJump()
      }
    }, 200)
    return 'follow started'
  }

  stopFollow () {
    this.follow = false
    if (this.followTimer) { clearInterval(this.followTimer); this.followTimer = null }
    this.setControl('forward', false)
    this.setControl('sprint', false)
    this.setControl('jump', false)
    return 'follow stopped'
  }

  async doAttack (filter) {
    // Players are only attacked when explicitly named ("player" or a
    // username); otherwise hostile mobs only, never the user.
    const f = filter ? filter.toLowerCase() : null
    const explicitPlayer = Boolean(f && (f === 'player' ||
      Object.values(this.bot.entities || {}).some(e => e && e.type === 'player' &&
        (e.username || '').toLowerCase().includes(f))))
    const t = explicitPlayer
      ? this.nearestEntity(f === 'player' ? null : filter, { playersOnly: true })
      : this.nearestEntity(filter, { hostileOnly: true })
    if (!t) return filter ? `no hostile mob matching ${filter}` : 'no hostile mob nearby'
    try { await this.aimAt(t.entity.position.offset(0, (t.entity.height || 1.8) * 0.85, 0)) } catch {}
    this.bot.attack(t.entity)
    return `attacked ${t.entity.username || t.entity.name} at ${round1(t.distance)}m`
  }

  startCombat (filter, lowHealth) {
    if (filter && filter.toLowerCase() === 'player') return 'combat never targets players'
    this.stopCombat()
    this.combat = { filter: filter || null, lowHealth: lowHealth || 0, startedAt: Date.now(), attacks: 0 }
    let lastAttack = 0
    this.combatTimer = setInterval(async () => {
      if (!this.spawned || !this.combat) return
      if (this.combat.lowHealth && this.bot.health != null && this.bot.health <= this.combat.lowHealth) {
        this.lastCombatResult = `retreated at health ${this.bot.health}`
        this.stopCombat('low health')
        this.doFlee(3)
        return
      }
      const t = this.nearestEntity(this.combat.filter, { hostileOnly: true })
      if (!t) {
        this.lastCombatResult = `target gone after ${this.combat.attacks} attacks`
        this.stopCombat('target gone')
        this.clearControls()
        return
      }
      // Face the mob (not the user), smoothly.
      try { await this.lookAtEntity(t.entity) } catch {}
      this.setControl('forward', t.distance > 3)
      this.setControl('sprint', t.distance > 6)
      if (t.distance <= 3.4 && Date.now() - lastAttack >= 600) {
        lastAttack = Date.now()
        this.combat.attacks++
        try { this.bot.attack(t.entity) } catch {}
      }
    }, 200)
    return `combat started${filter ? ' vs ' + filter : ''}`
  }

  stopCombat (why) {
    if (this.combatTimer) { clearInterval(this.combatTimer); this.combatTimer = null }
    if (this.combat && why) log('[java] combat stopped:', why)
    this.combat = null
    return 'combat stopped'
  }

  doFlee (seconds) {
    const t = this.nearestEntity(this.combat?.filter, { hostileOnly: true })
    this.stopCombat('flee')
    if (t) {
      // Face away from the threat, then sprint.
      const me = this.bot.entity.position
      const away = me.offset(me.x - t.entity.position.x, 0, me.z - t.entity.position.z)
      this.smoothLookAt(away.offset(0, 1.6, 0), true).catch(() => {})
    }
    this.setControl('sprint', true)
    this.setControl('forward', true)
    setTimeout(() => { this.setControl('forward', false); this.setControl('sprint', false) }, seconds * 1000)
    return `fleeing for ${seconds}s`
  }

  dragonStatus () {
    const dragon = this.entityList('dragon')
    const crystals = this.entityList('crystal')
    return { dragon, crystals: crystals.length, health: this.bot?.health ?? null }
  }

  async doDig () {
    const block = this.bot.blockAtCursor(4.5)
    if (!block) return 'no block in reach'
    const name = block.name
    try {
      await this.aimAt(block.position.offset(0.5, 0.5, 0.5))
      await this.bot.dig(block)
      return `dug ${name}`
    } catch (e) {
      return `dig failed: ${e.message}`
    }
  }

  async doPlace () {
    const held = this.bot.heldItem
    if (!held) return 'nothing in hand (equip a block first)'
    const ref = this.bot.blockAtCursor(4.5)
    if (!ref) return 'no block in reach to place against'
    try {
      await this.aimAt(ref.position.offset(0.5, 1, 0.5))
      await this.bot.placeBlock(ref, { x: 0, y: 1, z: 0 })
      return `placed ${held.name}`
    } catch (e) {
      return `place failed: ${e.message}`
    }
  }

  // "Chop N logs": repeatedly find the nearest log, walk to it, dig it,
  // until N logs are dug, then come back near the user.
  // Walk over nearby dropped items to pick them up.
  async pickupNearby (maxDist = 16) {
    let picked = 0
    for (let i = 0; i < 8 && this.spawned; i++) {
      const items = Object.values(this.bot.entities || {})
        .filter(e => e && e.name === 'item' && e.position &&
          this.bot.entity.position.distanceTo(e.position) <= maxDist)
        .sort((a, b) => this.bot.entity.position.distanceTo(a.position) - this.bot.entity.position.distanceTo(b.position))
      if (!items.length) break
      const before = this.bot.inventory.items().reduce((a, x) => a + x.count, 0)
      await this.doGoto(items[0].position.x, items[0].position.y, items[0].position.z, 0.6)
      await sleep(500)
      const after = this.bot.inventory.items().reduce((a, x) => a + x.count, 0)
      if (after > before) picked += after - before
      else break
    }
    return picked
  }

  async doChop (count = 3) {
    const bot = this.bot
    const want = Math.max(1, Math.min(64, Math.floor(count) || 3))
    const wasFollowing = this.follow
    if (wasFollowing) this.stopFollow()
    let dug = 0
    try {
      const ids = []
      for (const [name, b] of Object.entries(bot.registry?.blocksByName || {})) {
        if (name.endsWith('_log') || name.endsWith('_stem')) ids.push(b.id)
      }
      if (!ids.length) return 'log block types unknown'
      while (dug < want && this.spawned) {
        const found = bot.findBlock({ matching: ids, maxDistance: 32 })
        if (!found) break
        if (bot.entity.position.distanceTo(found.position) > 3.5) {
          await this.doGoto(found.position.x, found.position.y, found.position.z, 2.4)
        }
        const block = bot.blockAt(found.position)
        if (!block || !/(_log|_stem)$/.test(block.name)) break
        if (bot.entity.position.distanceTo(block.position) > 4.5) break
        await this.aimAt(block.position.offset(0.5, 0.5, 0.5))
        await bot.dig(block)
        dug++
        await sleep(400)
        await this.pickupNearby(8) // collect the dropped log
      }
      const t = this.nearestEntity(null, { playersOnly: true })
      let back = false
      if (t) {
        const r = await this.doGoto(t.entity.position.x, t.entity.position.y, t.entity.position.z, 2.2)
        back = String(r).startsWith('arrived')
      }
      if (!dug) return 'no tree (log) found nearby or could not reach it'
      return `chopped ${dug}/${want} log(s)${back ? ' and came back' : ' (could not fully return)'}`
    } catch (e) {
      return `chop failed after ${dug} log(s): ${e.message}`
    } finally {
      if (wasFollowing && this.spawned) this.startFollow()
    }
  }

  async doGoto (x, y, z, tolerance = 1.2) {
    // Simple straight-line walk (no pathfinding yet): face the point and
    // walk until close or timeout. Terrain-aware pathing is a later step.
    const Vec3 = require('vec3')
    const goal = new Vec3(x, y, z)
    const deadline = Date.now() + 60000
    this.setControl('forward', true)
    try {
      while (Date.now() < deadline && this.spawned) {
        const me = this.bot.entity.position
        const flat = Math.hypot(goal.x - me.x, goal.z - me.z)
        if (flat < tolerance) return `arrived near ${x},${y},${z}`
        await this.smoothLookAt(goal.offset(0, 1.6, 0))
        this.checkStuck(true)
        this.applyDetour()
        this.setControl('sprint', flat > 8)
        const front = this.bot.blockAtCursor(1.2)
        if (front && this.bot.entity.onGround) this.doJump()
        await sleep(250)
      }
      return 'goto timed out'
    } finally {
      this.setControl('forward', false)
      this.setControl('sprint', false)
      this.setControl('left', false)
      this.setControl('right', false)
      this.detour = null
    }
  }

  countItem (re) {
    return this.bot.inventory.items().filter(i => re.test(i.name)).reduce((a, i) => a + i.count, 0)
  }

  // Manual 2x2 inventory crafting via window clicks. bot.craft() times
  // out waiting for updateSlot through ViaVersion on this server and
  // eats materials, so planks/table are done by hand here.
  async manualCraft (ingredientRe, gridSlots) {
    const bot = this.bot
    // Return anything left in the crafting grid first.
    for (const slot of [1, 2, 3, 4]) {
      if (bot.inventory.slots[slot]) { await bot.clickWindow(slot, 0, 1); await sleep(200) }
    }
    if (bot.inventory.selectedItem) {
      const empty = bot.inventory.firstEmptySlotRange(9, 45)
      if (empty !== null) await bot.clickWindow(empty, 0, 0)
      await sleep(200)
    }
    const ing = bot.inventory.items().find(i => ingredientRe.test(i.name))
    if (!ing) return null
    await bot.clickWindow(ing.slot, 0, 0) // pick up stack
    await sleep(250)
    for (const slot of gridSlots) {
      await bot.clickWindow(slot, 1, 0) // right-click: place 1
      await sleep(250)
    }
    // Put the rest of the stack back.
    if (bot.inventory.selectedItem) { await bot.clickWindow(ing.slot, 0, 0); await sleep(250) }
    const result = bot.inventory.slots[0]
    if (!result) {
      // Take ingredients back out.
      for (const slot of gridSlots) {
        if (bot.inventory.slots[slot]) { await bot.clickWindow(slot, 0, 1); await sleep(200) }
      }
      return null
    }
    const resultName = result.name
    await bot.clickWindow(0, 0, 1) // shift-click result into inventory
    await sleep(400)
    return resultName
  }

  async craftByName (name, count = 1) {
    const item = this.bot.registry?.itemsByName?.[name]
    if (!item) return `unknown item ${name}`
    const recipes = this.bot.recipesFor(item.id, null, count, null)
    if (!recipes.length) return `no recipe / not enough materials for ${name}`
    await this.bot.craft(recipes[0], count, null)
    return `crafted ${name} x${count}`
  }

  // craft crafting_table: logs -> planks -> table, chopping if needed.
  async doCraft (name) {
    const alias = { table: 'crafting_table', '作業台': 'crafting_table', planks: null }
    let target = alias[name] !== undefined ? alias[name] : name
    try {
      if (target === 'crafting_table') {
        if (this.countItem(/_planks$/) < 4) {
          if (this.countItem(/(_log|_stem)$/) < 1) {
            const r = await this.doChop(1)
            log('[java] craft auto-chop:', r)
          }
          const logItem = this.bot.inventory.items().find(i => /(_log|_stem)$/.test(i.name))
          if (!logItem) return 'no log available to make planks'
          const made = await this.manualCraft(/(_log|_stem)$/, [1])
          if (!made) return 'manual planks craft failed (no result)'
        }
        const made = await this.manualCraft(/_planks$/, [1, 2, 3, 4])
        return made === 'crafting_table' ? 'crafted crafting_table x1' : `manual table craft failed (result=${made})`
      }
      if (!target) { // planks from any log
        const logItem = this.bot.inventory.items().find(i => /(_log|_stem)$/.test(i.name))
        if (!logItem) return 'no log in inventory'
        const made = await this.manualCraft(/(_log|_stem)$/, [1])
        return made ? `crafted ${made}` : 'manual planks craft failed'
      }
      return await this.craftByName(target, 1)
    } catch (e) {
      return `craft failed: ${e.message}`
    }
  }

  // Place an inventory block on the ground next to us (near the user
  // when following). Tries the 4 neighbouring ground blocks.
  async doPlaceItem (name) {
    const item = this.bot.inventory.items().find(i => i.name === name || i.name.includes(name))
    if (!item) return `no ${name} in inventory`
    const wasFollowing = this.follow
    if (wasFollowing) this.stopFollow()
    try {
      await this.bot.equip(item, 'hand')
      const me = this.bot.entity.position.floored()
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, -1]]) {
        const ref = this.bot.blockAt(me.offset(dx, -1, dz))
        const above = this.bot.blockAt(me.offset(dx, 0, dz))
        if (!ref || ref.name === 'air' || !above || above.name !== 'air') continue
        await this.aimAt(ref.position.offset(0.5, 1, 0.5))
        await this.bot.placeBlock(ref, { x: 0, y: 1, z: 0 })
        return `placed ${item.name} at ${me.x + dx},${me.y},${me.z + dz}`
      }
      return `no empty ground spot next to me to place ${item.name}`
    } catch (e) {
      return `place failed: ${e.message}`
    } finally {
      if (wasFollowing && this.spawned) this.startFollow()
    }
  }

  async doDrop (name) {
    const items = this.bot.inventory.items()
    if (!items.length) return 'nothing to drop'
    if (!name || name === 'held') {
      const held = this.bot.heldItem
      if (!held) return 'nothing in hand'
      await this.bot.tossStack(held)
      return `dropped ${held.name} x${held.count}`
    }
    if (name === 'all') {
      for (const i of items) await this.bot.tossStack(i)
      return `dropped everything (${items.length} stacks)`
    }
    const item = items.find(i => i.name.includes(name))
    if (!item) return `no item matching ${name}`
    await this.bot.tossStack(item)
    return `dropped ${item.name} x${item.count}`
  }

  async doSwapHands () {
    const held = this.bot.heldItem
    const off = this.bot.inventory.slots[45]
    if (held) { await this.bot.equip(held, 'off-hand'); return `moved ${held.name} to off-hand` }
    if (off) { await this.bot.equip(off, 'hand'); return `moved ${off.name} to main hand` }
    return 'both hands empty'
  }

  async doOpen (name) {
    const ids = []
    for (const [n, b] of Object.entries(this.bot.registry?.blocksByName || {})) {
      if (n.includes(name)) ids.push(b.id)
    }
    if (!ids.length) return `unknown block ${name}`
    const block = this.bot.findBlock({ matching: ids, maxDistance: 16 })
    if (!block) return `no ${name} nearby`
    if (this.bot.entity.position.distanceTo(block.position) > 3.5) {
      await this.doGoto(block.position.x, block.position.y, block.position.z, 2.4)
    }
    await this.aimAt(block.position.offset(0.5, 0.5, 0.5))
    if (name.includes('chest') || name.includes('barrel') || name.includes('shulker')) {
      this.openWindow = await this.bot.openChest(block)
    } else {
      this.openWindow = await this.bot.openBlock(block)
    }
    return `opened ${block.name}`
  }

  doCloseWindow () {
    try { this.openWindow && this.openWindow.close() } catch {}
    this.openWindow = null
    return 'closed window'
  }

  async doShoot (filter) {
    const bow = this.bot.inventory.items().find(i => i.name === 'bow' || i.name === 'crossbow')
    if (!bow) return 'no bow in inventory'
    const t = this.nearestEntity(filter, { hostileOnly: true })
    await this.bot.equip(bow, 'hand')
    if (t) await this.aimAt(t.entity.position.offset(0, (t.entity.height || 1.8) * 0.7, 0))
    this.bot.activateItem()
    await sleep(1200)
    this.bot.deactivateItem()
    return t ? `shot at ${t.entity.name}` : 'shot (no target)'
  }

  async doGuard (on) {
    if (!on) { try { this.bot.deactivateItem() } catch {}; return 'guard off' }
    const shield = this.bot.inventory.items().find(i => i.name === 'shield')
    if (!shield) return 'no shield in inventory'
    await this.bot.equip(shield, 'off-hand')
    this.bot.activateItem(true)
    return 'guarding with shield'
  }

  doSwim (seconds) {
    // Hold jump to float/swim up for a while.
    this.setControl('jump', true)
    this.setControl('forward', true)
    setTimeout(() => { this.setControl('jump', false); this.setControl('forward', false) }, seconds * 1000)
    return `swimming up for ${seconds}s`
  }

  async doDoor () {
    const ids = []
    for (const [n, b] of Object.entries(this.bot.registry?.blocksByName || {})) {
      if (n.endsWith('_door') || n.endsWith('_trapdoor') || n.endsWith('_fence_gate')) ids.push(b.id)
    }
    const block = this.bot.findBlock({ matching: ids, maxDistance: 8 })
    if (!block) return 'no door nearby'
    if (this.bot.entity.position.distanceTo(block.position) > 3.5) {
      await this.doGoto(block.position.x, block.position.y, block.position.z, 2.2)
    }
    await this.aimAt(block.position.offset(0.5, 0.5, 0.5))
    await this.bot.activateBlock(block)
    return `used ${block.name}`
  }

  async doSleep () {
    const ids = []
    for (const [n, b] of Object.entries(this.bot.registry?.blocksByName || {})) {
      if (n.endsWith('_bed')) ids.push(b.id)
    }
    const block = this.bot.findBlock({ matching: ids, maxDistance: 16 })
    if (!block) return 'no bed nearby'
    if (this.bot.entity.position.distanceTo(block.position) > 3) {
      await this.doGoto(block.position.x, block.position.y, block.position.z, 2)
    }
    await this.aimAt(block.position.offset(0.5, 0.5, 0.5))
    await this.bot.sleep(block)
    return 'sleeping'
  }

  inventoryList () {
    if (!this.bot || !this.bot.inventory) return []
    return this.bot.inventory.items().map(i => ({ name: i.name, count: i.count, slot: i.slot }))
  }

  async doEquip (name) {
    const item = this.bot.inventory.items().find(i => i.name.toLowerCase().includes(name.toLowerCase()))
    if (!item) return `no item matching ${name}`
    await this.bot.equip(item, 'hand')
    return `equipped ${item.name}`
  }

  async doEat () {
    const food = this.bot.inventory.items().find(i => /bread|apple|beef|porkchop|chicken|carrot|potato|melon|berries|stew|cooked|mutton|rabbit|cod|salmon|cookie|pie|kelp/.test(i.name))
    if (!food) return 'no food in inventory'
    await this.bot.equip(food, 'hand')
    await this.bot.consume()
    return `ate ${food.name}`
  }

  // Returns a string, or a Promise<string> for async actions. The HTTP
  // layer awaits either.
  handleCommand (raw) {
    const line = String(raw || '').trim()
    log('[java-control] command:', line)
    if (!this.spawned && line !== 'status' && line !== 'quit') return 'not spawned yet (java)'
    if (line === 'jump') return this.doJump()
    if (line.startsWith('chat ')) { this.bot.chat(line.slice(5)); return 'chat sent' }
    if (line === 'follow start') return this.startFollow()
    if (line === 'follow stop') return this.stopFollow()
    const move = line.match(/^move (forward|back|left|right)(?: ([0-9.]+))?$/)
    if (move) return this.doMove(move[1], Number(move[2] || 1))
    if (line === 'stop') {
      this.clearControls(); this.stopFollow(); this.stopCombat('stop')
      return 'stopped'
    }
    if (line === 'look player' || line === 'lookat player') {
      const t = this.nearestEntity(null, { playersOnly: true })
      if (!t) return 'no other player known'
      return this.lookAtEntity(t.entity).then(() => `looking at ${t.entity.username}`)
    }
    const look = line.match(/^look (-?[0-9.]+) (-?[0-9.]+)$/)
    if (look) {
      // Degrees, same convention as the Bedrock core.
      const yaw = Number(look[1]) * Math.PI / 180
      const pitch = Number(look[2]) * Math.PI / 180
      return this.bot.look(yaw, pitch, false).then(() => `yaw=${look[1]} pitch=${look[2]}`)
    }
    if (line === 'sneak on') { this.setControl('sneak', true); return 'sneak on' }
    if (line === 'sneak off') { this.setControl('sneak', false); return 'sneak off' }
    if (line === 'sprint on') { this.setControl('sprint', true); return 'sprint on' }
    if (line === 'sprint off') { this.setControl('sprint', false); return 'sprint off' }
    if (line === 'swing') { this.bot.swingArm(); return 'swung' }
    if (line === 'attack') return this.doAttack(null)
    const attackFilter = line.match(/^attack (\S+)$/)
    if (attackFilter) return this.doAttack(attackFilter[1])
    if (line === 'entities') return JSON.stringify(this.entityList())
    const entitiesFilter = line.match(/^entities (\S+)$/)
    if (entitiesFilter) return JSON.stringify(this.entityList(entitiesFilter[1]))
    if (line === 'combat stop') { this.stopCombat('command'); this.clearControls(); return 'combat stopped' }
    const combatStart = line.match(/^combat start(?: (\S+))?(?: ([0-9.]+))?$/)
    if (combatStart) return this.startCombat(combatStart[1] || null, Number(combatStart[2] || 0))
    const flee = line.match(/^flee(?: ([0-9.]+))?$/)
    if (flee) return this.doFlee(Number(flee[1] || 3))
    if (line === 'dragon' || line === 'dragon status') return JSON.stringify(this.dragonStatus())
    if (line === 'dig') return this.doDig()
    const chop = line.match(/^(?:chop|tree)(?: tree)?(?: ([0-9]+))?$/)
    if (chop) return this.doChop(chop[1] ? Number(chop[1]) : 3)
    if (line === 'place') return this.doPlace()
    const goto = line.match(/^goto (-?[0-9.]+) (-?[0-9.]+) (-?[0-9.]+)$/)
    if (goto) return this.doGoto(Number(goto[1]), Number(goto[2]), Number(goto[3]))
    if (line === 'inventory') return JSON.stringify(this.inventoryList())
    const equip = line.match(/^equip (\S+)$/)
    if (equip) return this.doEquip(equip[1])
    if (line === 'eat') return this.doEat()
    const craft = line.match(/^craft (\S+)$/)
    if (craft) return this.doCraft(craft[1])
    if (line === 'pickup') return this.pickupNearby(24).then(n => `picked up ${n} item(s)`)
    const placeItem = line.match(/^placeitem (\S+)$/)
    if (placeItem) return this.doPlaceItem(placeItem[1])
    const drop = line.match(/^drop(?: (\S+))?$/)
    if (drop) return this.doDrop(drop[1] || null)
    if (line === 'swap' || line === 'swap hands') return this.doSwapHands()
    const open = line.match(/^open (\S+)$/)
    if (open) return this.doOpen(open[1])
    if (line === 'close') return this.doCloseWindow()
    const shoot = line.match(/^shoot(?: (\S+))?$/)
    if (shoot) return this.doShoot(shoot[1] || null)
    if (line === 'guard on') return this.doGuard(true)
    if (line === 'guard off') return this.doGuard(false)
    const swim = line.match(/^swim(?: ([0-9.]+))?$/)
    if (swim) return this.doSwim(Number(swim[1] || 3))
    if (line === 'door') return this.doDoor()
    if (line === 'sleep') return this.doSleep()
    if (line === 'wake') { try { this.bot.wake() } catch {}; return 'woke up' }
    if (line === 'status') return JSON.stringify(this.status())
    if (line === 'quit') { setTimeout(() => this.disconnect('quit command'), 100); return 'quitting (disconnect)' }
    return 'unknown command (jump | chat <text> | move forward/back/left/right [sec] | stop | follow start/stop | look player | look <yaw> <pitch> | sneak on/off | sprint on/off | swing | attack [filter] | entities [filter] | combat start [filter] [lowHealth] | combat stop | flee [sec] | dragon | dig | place | chop [n]/tree [n] | goto <x> <y> <z> | inventory | equip <name> | eat | craft <name> | placeitem <name> | status | quit)'
  }

  status () {
    const bot = this.bot
    return {
      phase: this.phase,
      spawned: this.spawned,
      target: this.target,
      username: this.target?.username || this.username,
      version: bot?.version || null,
      position: bot?.entity?.position ? roundPos(bot.entity.position) : null,
      health: bot?.health ?? null,
      food: bot?.food ?? null,
      follow: this.follow,
      combat: this.combat ? { filter: this.combat.filter, attacks: this.combat.attacks } : null,
      lastCombatResult: this.lastCombatResult,
      entities: this.entityList().slice(0, 20),
      players: bot ? Object.keys(bot.players || {}) : [],
      inventory: this.inventoryList().slice(0, 40),
      lastChatEcho: this.lastChatEcho,
      lastChatFrom: this.lastChatFrom,
      chatHistory: this.chatHistory,
      systemMessages: this.systemMessages,
      lastDeathAt: this.lastDeathAt,
      lastError: this.lastError,
      spawnedAt: this.spawnedAt,
      diag: this.diag
    }
  }
}

// Server-list ping over raw TCP: distinguishes "server/proxy not
// accepting" from "login rejected" without a full bot join.
function probeJava (host, port) {
  return new Promise((resolve) => {
    let done = false
    const finish = (r) => { if (!done) { done = true; resolve(r) } }
    try {
      const mc = require('minecraft-protocol')
      const timer = setTimeout(() => finish({ ok: false, error: 'ping timeout 10s' }), 10000)
      mc.ping({ host, port: Number(port) }, (err, res) => {
        clearTimeout(timer)
        if (err) return finish({ ok: false, error: String(err.message || err) })
        finish({
          ok: true,
          version: res && res.version,
          players: res && res.players,
          description: JSON.stringify(res && res.description).slice(0, 200)
        })
      })
    } catch (e) { finish({ ok: false, error: String(e.message || e) }) }
  })
}

function round1 (n) { return Math.round(n * 10) / 10 }
function roundPos (p) { return { x: round1(p.x), y: round1(p.y), z: round1(p.z) } }
function sleep (ms) { return new Promise(r => setTimeout(r, ms)) }

module.exports = { JavaBot, probeJava }
