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
//   flee [sec] | dragon | dig | place | status | quit
// Java extras: goto <x> <y> <z> | inventory | equip <name> | eat

function log (...args) { console.log(new Date().toISOString(), ...args) }

const CONTROLS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak']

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
    this.onQuit = null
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
    bot.once('login', () => this.note(`login ok version=${bot.version}`))

    bot.once('spawn', () => {
      this.phase = 'spawned'
      this.spawnedAt = Date.now()
      log('[java] SPAWNED at', JSON.stringify(bot.entity?.position), 'version=', bot.version)
      setTimeout(() => { try { bot.chat('こんにちは！Museだよ✨') } catch {} }, 1000)
    })
    bot.on('chat', (from, message) => {
      log('[java] chat:', from, message)
      if (from === name) this.lastChatEcho = message
      else this.lastChatFrom = { from, message, at: Date.now() }
    })
    bot.on('death', () => {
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

  nearestEntity (filter, { playersOnly = false } = {}) {
    if (!this.bot) return null
    const me = this.bot.entity
    let best = null
    let bestDist = Infinity
    for (const e of Object.values(this.bot.entities || {})) {
      if (!e || e === me || !e.position) continue
      if (playersOnly && e.type !== 'player') continue
      if (filter && !`${e.name || ''} ${e.username || ''}`.toLowerCase().includes(filter.toLowerCase())) continue
      const d = me.position.distanceTo(e.position)
      if (d < bestDist) { bestDist = d; best = e }
    }
    return best ? { entity: best, distance: bestDist } : null
  }

  async lookAtEntity (e) {
    const target = e.position.offset(0, (e.height || 1.8) * 0.85, 0)
    await this.bot.lookAt(target, true)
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

  startFollow () {
    this.follow = true
    if (this.followTimer) clearInterval(this.followTimer)
    this.followTimer = setInterval(async () => {
      if (!this.spawned || !this.follow) return
      const t = this.nearestEntity(null, { playersOnly: true })
      if (!t) { this.setControl('forward', false); return }
      try { await this.lookAtEntity(t.entity) } catch {}
      this.setControl('forward', t.distance > 2.5)
      this.setControl('sprint', t.distance > 7)
      // Hop if a block is right in front (simple terrain help).
      const front = this.bot.blockAtCursor(1.2)
      if (front && t.distance > 2.5 && this.bot.entity.onGround) this.doJump()
    }, 200)
    return 'follow started'
  }

  stopFollow () {
    this.follow = false
    if (this.followTimer) { clearInterval(this.followTimer); this.followTimer = null }
    this.setControl('forward', false)
    this.setControl('sprint', false)
    return 'follow stopped'
  }

  async doAttack (filter) {
    const t = this.nearestEntity(filter)
    if (!t) return filter ? `no entity matching ${filter}` : 'no entity nearby'
    try { await this.lookAtEntity(t.entity) } catch {}
    this.bot.attack(t.entity)
    return `attacked ${t.entity.username || t.entity.name} at ${round1(t.distance)}m`
  }

  startCombat (filter, lowHealth) {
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
      const t = this.nearestEntity(this.combat.filter)
      if (!t) {
        this.lastCombatResult = `target gone after ${this.combat.attacks} attacks`
        this.stopCombat('target gone')
        this.clearControls()
        return
      }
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
    const t = this.nearestEntity(this.combat?.filter)
    this.stopCombat('flee')
    if (t) {
      // Face away from the threat, then sprint.
      const me = this.bot.entity.position
      const away = me.offset(me.x - t.entity.position.x, 0, me.z - t.entity.position.z)
      this.bot.lookAt(away.offset(0, 1.6, 0), true).catch(() => {})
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
      await this.bot.placeBlock(ref, { x: 0, y: 1, z: 0 })
      return `placed ${held.name}`
    } catch (e) {
      return `place failed: ${e.message}`
    }
  }

  async doGoto (x, y, z) {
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
        if (flat < 1.2) return `arrived near ${x},${y},${z}`
        await this.bot.lookAt(goal.offset(0, 1.6, 0), true)
        this.setControl('sprint', flat > 8)
        const front = this.bot.blockAtCursor(1.2)
        if (front && this.bot.entity.onGround) this.doJump()
        await sleep(250)
      }
      return 'goto timed out'
    } finally {
      this.setControl('forward', false)
      this.setControl('sprint', false)
    }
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
    const food = this.bot.inventory.items().find(i => /bread|apple|beef|pork|chicken|carrot|potato|melon|berries|stew|cooked/.test(i.name))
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
      return this.bot.look(yaw, pitch, true).then(() => `yaw=${look[1]} pitch=${look[2]}`)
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
    if (line === 'place') return this.doPlace()
    const goto = line.match(/^goto (-?[0-9.]+) (-?[0-9.]+) (-?[0-9.]+)$/)
    if (goto) return this.doGoto(Number(goto[1]), Number(goto[2]), Number(goto[3]))
    if (line === 'inventory') return JSON.stringify(this.inventoryList())
    const equip = line.match(/^equip (\S+)$/)
    if (equip) return this.doEquip(equip[1])
    if (line === 'eat') return this.doEat()
    if (line === 'status') return JSON.stringify(this.status())
    if (line === 'quit') { setTimeout(() => this.disconnect('quit command'), 100); return 'quitting (disconnect)' }
    return 'unknown command (jump | chat <text> | move forward/back/left/right [sec] | stop | follow start/stop | look player | look <yaw> <pitch> | sneak on/off | sprint on/off | swing | attack [filter] | entities [filter] | combat start [filter] [lowHealth] | combat stop | flee [sec] | dragon | dig | place | goto <x> <y> <z> | inventory | equip <name> | eat | status | quit)'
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
