'use strict'
// Bot core: movement physics + command handling, adapted from ../bot/bot.js
// (packet-verified locally against protocol 2259). Transport/auth live in server.js.

function log (...args) { console.log(new Date().toISOString(), ...args) }

class BotCore {
  constructor (username) {
    this.username = username
    this.client = null
    this.tick = 0n
    this.moveTimer = null
    this.onQuit = null
    this.state = {
      spawned: false,
      position: null,
      groundY: null,
      yaw: 0,
      pitch: 0,
      vy: 0,
      jumping: false,
      follow: false,
      sneak: false,
      sprint: false,
      moveDir: null,
      moveUntil: 0,
      runtimeId: null,
      others: new Map(),
      // Entity tracking + combat (Ender Dragon groundwork, see ../ENDER_DRAGON.md)
      entities: new Map(), // runtimeId(string) -> {runtimeId, uniqueId, type, position, velocity, health, lastSeen}
      health: null,
      hunger: null,
      combat: null, // {targetId, startedAt, lastAttackAt, attacks, reach, lowHealth}
      fleeUntil: 0,
      fleeFromId: null,
      lastCombatResult: null,
      lastChatEcho: null,
      lastChatFrom: null,
      corrections: 0,
      maxYDuringJump: null
    }
  }

  attach (client) {
    this.client = client
    const s = this.state
    client.on('start_game', (p) => {
      s.position = { ...p.player_position }
      s.groundY = p.player_position.y
      s.yaw = p.rotation?.z ?? 0
      s.pitch = p.rotation?.x ?? 0
      s.runtimeId = p.runtime_entity_id
      log('[bot] start_game position=', JSON.stringify(s.position), 'gamemode=', p.player_gamemode)
    })
    client.on('spawn', () => {
      s.spawned = true
      log('[bot] SPAWNED at', JSON.stringify(s.position))
      if (!this.moveTimer) this.moveTimer = setInterval(() => this.stepMovement(), 50)
    })
    client.on('text', (p) => {
      log('[bot] text:', JSON.stringify({ type: p.type, source_name: p.source_name, message: p.message }))
      if (p.source_name === this.username) s.lastChatEcho = p.message
      else if (p.source_name) s.lastChatFrom = { from: p.source_name, message: p.message, at: Date.now() }
    })
    client.on('add_player', (p) => {
      s.others.set(String(p.runtime_id), { username: p.username, position: { ...p.position } })
      s.entities.set(String(p.runtime_id), {
        runtimeId: String(p.runtime_id), uniqueId: p.unique_id != null ? String(p.unique_id) : null,
        type: 'player', username: p.username, position: { ...p.position }, velocity: p.velocity ? { ...p.velocity } : null,
        health: null, lastSeen: Date.now()
      })
      log('[bot] add_player', p.username, JSON.stringify(p.position))
    })
    client.on('add_entity', (p) => {
      const healthAttr = (p.attributes || []).find(a => /health/i.test(a.name || ''))
      s.entities.set(String(p.runtime_id), {
        runtimeId: String(p.runtime_id), uniqueId: p.unique_id != null ? String(p.unique_id) : null,
        type: p.entity_type, position: { ...p.position }, velocity: p.velocity ? { ...p.velocity } : null,
        yaw: p.yaw, pitch: p.pitch, health: healthAttr ? healthAttr.value : null, lastSeen: Date.now()
      })
      log('[bot] add_entity', p.entity_type, 'id=', String(p.runtime_id), JSON.stringify(p.position))
    })
    client.on('remove_entity', (p) => {
      // remove_entity carries the unique id, not the runtime id
      const uid = String(p.entity_id_self)
      for (const [id, e] of s.entities) {
        if (e.uniqueId === uid || id === uid) {
          s.entities.delete(id)
          s.others.delete(id)
          if (s.combat && s.combat.targetId === id) {
            s.lastCombatResult = `target ${e.type} removed after ${s.combat.attacks} attacks`
            log('[bot] combat target removed:', e.type)
            s.combat = null
          }
          log('[bot] remove_entity', e.type, 'id=', id)
          break
        }
      }
    })
    client.on('move_player', (p) => {
      const o = s.others.get(String(p.runtime_id))
      if (o) o.position = { ...p.position }
      const e = s.entities.get(String(p.runtime_id))
      if (e) { e.position = { ...p.position }; e.lastSeen = Date.now() }
    })
    client.on('move_entity', (p) => {
      const o = s.others.get(String(p.runtime_entity_id))
      if (o) o.position = { ...p.position }
      const e = s.entities.get(String(p.runtime_entity_id))
      if (e) { e.position = { ...p.position }; e.lastSeen = Date.now() }
    })
    client.on('move_entity_delta', (p) => {
      const e = s.entities.get(String(p.runtime_entity_id))
      if (!e || !e.position) return
      if (p.x != null) e.position.x = p.x
      if (p.y != null) e.position.y = p.y
      if (p.z != null) e.position.z = p.z
      e.lastSeen = Date.now()
    })
    client.on('update_attributes', (p) => {
      const attrs = p.attributes || []
      if (s.runtimeId != null && String(p.runtime_entity_id) === String(s.runtimeId)) {
        for (const a of attrs) {
          if (/health/i.test(a.name || '')) s.health = a.current
          if (/hunger/i.test(a.name || '')) s.hunger = a.current
        }
      } else {
        const e = s.entities.get(String(p.runtime_entity_id))
        const h = attrs.find(a => /health/i.test(a.name || ''))
        if (e && h) e.health = h.current ?? h.value ?? e.health
      }
    })
    client.on('set_health', (p) => { s.health = p.health })
    client.on('respawn', (p) => {
      // state: 0 searching, 1 ready to spawn, 2 client ready (our reply)
      log('[bot] respawn state=', p.state, JSON.stringify(p.position))
      if (p.position) { s.position = { ...p.position }; s.groundY = p.position.y; s.vy = 0; s.jumping = false }
      s.combat = null
      s.follow = false
      if (p.state === 1 && this.client) {
        this.client.queue('respawn', { position: p.position, state: 2, runtime_entity_id: s.runtimeId ?? p.runtime_entity_id ?? 0n })
      }
    })
    client.on('correct_player_move_prediction', (p) => {
      s.corrections++
      if (s.position && Math.abs(p.position.y - s.position.y) > 2) {
        s.position = { ...p.position }
        s.groundY = p.position.y
      }
    })
    client.on('close', () => {
      s.spawned = false
      if (this.moveTimer) { clearInterval(this.moveTimer); this.moveTimer = null }
    })
  }

  detach () {
    this.state.spawned = false
    if (this.moveTimer) { clearInterval(this.moveTimer); this.moveTimer = null }
    this.client = null
  }

  sendChat (message) {
    this.client.queue('text', {
      needs_translation: false,
      category: 'authored',
      type: 'chat',
      source_name: this.username,
      message,
      xuid: '',
      platform_chat_id: '',
      has_filtered_message: false
    })
    log('[bot] chat sent:', message)
  }

  sendAuthInput (inputData, moveVector, delta) {
    const s = this.state
    if (!s.position || !this.client) return
    this.client.queue('player_auth_input', {
      pitch: s.pitch,
      yaw: s.yaw,
      position: s.position,
      move_vector: moveVector,
      head_yaw: s.yaw,
      input_data: inputData,
      input_mode: 'mouse',
      play_mode: 'normal',
      interaction_model: 'crosshair',
      interact_rotation: { x: s.pitch, z: s.yaw },
      tick: this.tick++,
      delta,
      analogue_move_vector: moveVector,
      camera_orientation: { x: 0, y: 0, z: 1 },
      raw_move_vector: moveVector
    })
  }

  // 20 Hz movement/physics loop (flat-ground prototype physics, as verified)
  stepMovement () {
    const s = this.state
    if (!s.spawned || !s.position) return
    const dt = 0.05
    const input = []
    const moveVector = { x: 0, z: 0 }
    const prev = { ...s.position }

    if (s.jumping || s.position.y > s.groundY + 0.001) {
      s.vy -= 32 * dt
      s.position.y += s.vy * dt
      if (s.maxYDuringJump === null || s.position.y > s.maxYDuringJump) s.maxYDuringJump = s.position.y
      if (s.position.y <= s.groundY) {
        s.position.y = s.groundY
        s.vy = 0
        s.jumping = false
      }
    }
    if (s.jumping) input.push('jumping', 'jump_current_raw')

    // Combat loop: face target, close in, attack on cooldown, back off if
    // too close or health is low. Flat-ground physics only (no pathfinding).
    const combatTarget = s.combat ? s.entities.get(s.combat.targetId) : null
    if (s.combat && !combatTarget) {
      s.lastCombatResult = 'target lost'
      s.combat = null
    }
    if (combatTarget && combatTarget.position) {
      const dx = combatTarget.position.x - s.position.x
      const dy = combatTarget.position.y - s.position.y
      const dz = combatTarget.position.z - s.position.z
      const dist = Math.hypot(dx, dz)
      s.yaw = Math.atan2(-dx, dz) * 180 / Math.PI
      s.pitch = -Math.atan2(dy, Math.max(dist, 0.001)) * 180 / Math.PI
      const lowHp = s.combat.lowHealth > 0 && s.health != null && s.health <= s.combat.lowHealth
      if (lowHp) {
        s.lastCombatResult = `retreated at health ${s.health}`
        log('[bot] combat retreat, health=', s.health)
        s.fleeFromId = s.combat.targetId
        s.fleeUntil = Date.now() + 3000
        s.combat = null
      } else if (dist > s.combat.reach) {
        const speed = 5.6 // sprint in
        const step = Math.min(speed * dt, dist - s.combat.reach * 0.8)
        s.position.x += (dx / dist) * step
        s.position.z += (dz / dist) * step
        moveVector.z = 1
        input.push('up', 'want_up', 'sprinting')
      } else if (dist < 1.0) {
        const step = Math.min(4.3 * dt, 1.0 - dist)
        s.position.x -= (dx / (dist || 1)) * step
        s.position.z -= (dz / (dist || 1)) * step
        moveVector.z = -1
        input.push('down')
      } else if (Math.abs(dy) < 3.5 && Date.now() - s.combat.lastAttackAt >= 600) {
        s.combat.lastAttackAt = Date.now()
        s.combat.attacks++
        this.attackEntity(combatTarget)
      }
    }

    // Flee: sprint directly away from the remembered entity
    if (!s.combat && s.fleeUntil > Date.now() && s.fleeFromId) {
      const threat = s.entities.get(s.fleeFromId)
      if (threat && threat.position) {
        const dx = s.position.x - threat.position.x
        const dz = s.position.z - threat.position.z
        const dist = Math.hypot(dx, dz) || 1
        s.yaw = Math.atan2(-dx, dz) * 180 / Math.PI
        s.position.x += (dx / dist) * 5.6 * dt
        s.position.z += (dz / dist) * 5.6 * dt
        moveVector.z = 1
        input.push('up', 'want_up', 'sprinting')
      }
    }

    if (s.follow && !s.combat) {
      let target = null
      let best = Infinity
      for (const p of s.others.values()) {
        if (!p.position) continue
        const dx = p.position.x - s.position.x
        const dz = p.position.z - s.position.z
        const d = Math.hypot(dx, dz)
        if (d < best) { best = d; target = { ...p, dx, dz, d } }
      }
      if (target && target.d > 2.0) {
        const speed = s.sprint ? 5.6 : 4.3
        const step = Math.min(speed * dt, target.d - 2.0)
        s.position.x += (target.dx / target.d) * step
        s.position.z += (target.dz / target.d) * step
        s.yaw = Math.atan2(-target.dx, target.dz) * 180 / Math.PI
        moveVector.z = 1
        input.push('up', 'want_up')
      }
    }

    if (s.moveDir && Date.now() < s.moveUntil && !s.follow && !s.combat) {
      const rad = s.yaw * Math.PI / 180
      const fwd = { x: -Math.sin(rad), z: Math.cos(rad) }
      const right = { x: -Math.cos(rad), z: -Math.sin(rad) }
      const dir = { forward: fwd, back: { x: -fwd.x, z: -fwd.z }, right, left: { x: -right.x, z: -right.z } }[s.moveDir]
      const speed = s.sneak ? 1.3 : s.sprint ? 5.6 : 4.3
      s.position.x += dir.x * speed * dt
      s.position.z += dir.z * speed * dt
      moveVector.z = s.moveDir === 'forward' ? 1 : s.moveDir === 'back' ? -1 : 0
      moveVector.x = s.moveDir === 'right' ? 1 : s.moveDir === 'left' ? -1 : 0
      input.push({ forward: 'up', back: 'down', left: 'left', right: 'right' }[s.moveDir])
    }
    if (s.sneak) input.push('sneaking', 'sneak_current_raw')
    if (s.sprint && (s.moveDir === 'forward' || s.follow)) input.push('sprinting')

    const delta = { x: s.position.x - prev.x, y: s.position.y - prev.y, z: s.position.z - prev.z }
    this.sendAuthInput(input, moveVector, delta)
  }

  doJump () {
    const s = this.state
    if (!s.spawned) return 'not spawned yet'
    if (s.jumping) return 'already jumping'
    s.jumping = true
    s.vy = 9.5
    s.maxYDuringJump = s.position.y
    this.sendAuthInput(['start_jumping', 'jumping', 'jump_pressed_raw', 'jump_current_raw'], { x: 0, z: 0 }, { x: 0, y: 0.42, z: 0 })
    log('[bot] jump started at', JSON.stringify(s.position))
    return 'jump started'
  }

  facing () {
    const rad = this.state.yaw * Math.PI / 180
    return { x: -Math.sin(rad), z: Math.cos(rad) }
  }

  blockInFront (dy = 0) {
    const f = this.facing()
    const s = this.state
    return {
      x: Math.floor(s.position.x + f.x * 1.2),
      y: Math.floor(s.position.y) + dy,
      z: Math.floor(s.position.z + f.z * 1.2)
    }
  }

  emptyItem () {
    return { network_id: 0, count: 0, metadata: 0, has_stack_id: false, block_runtime_id: 0, extra: { has_nbt: 'false', can_place_on: [], can_destroy: [] } }
  }

  doSwing () {
    this.client.queue('animate', { action_id: 'swing_arm', runtime_entity_id: this.state.runtimeId ?? 0n, data: 0, has_swing_source: false, hand: 'main_hand' })
    return 'swing sent'
  }

  nearestOther () {
    const s = this.state
    let best = null; let bd = Infinity
    for (const [id, p] of s.others) {
      if (!p.position) continue
      const d = Math.hypot(p.position.x - s.position.x, p.position.y - s.position.y, p.position.z - s.position.z)
      if (d < bd) { bd = d; best = { id, ...p, distance: d } }
    }
    return best
  }

  nearestEntity (filter = null, { includePlayers = false } = {}) {
    const s = this.state
    if (!s.position) return null
    let best = null; let bd = Infinity
    for (const e of s.entities.values()) {
      if (!e.position) continue
      if (!includePlayers && e.type === 'player') continue
      if (filter && !String(e.type).toLowerCase().includes(filter.toLowerCase()) &&
          !String(e.username || '').toLowerCase().includes(filter.toLowerCase())) continue
      const d = Math.hypot(e.position.x - s.position.x, e.position.y - s.position.y, e.position.z - s.position.z)
      if (d < bd) { bd = d; best = { ...e, distance: d } }
    }
    return best
  }

  entityList (filter = null) {
    const s = this.state
    return [...s.entities.values()]
      .filter(e => e.position && (!filter || String(e.type).toLowerCase().includes(filter.toLowerCase())))
      .map(e => ({
        id: e.runtimeId, type: e.type, username: e.username || undefined,
        position: e.position, health: e.health,
        distance: s.position ? Math.round(Math.hypot(e.position.x - s.position.x, e.position.y - s.position.y, e.position.z - s.position.z) * 10) / 10 : null
      }))
      .sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9))
  }

  attackEntity (target) {
    this.doSwing()
    this.client.queue('inventory_transaction', { transaction: {
      legacy: { legacy_request_id: 0 },
      transaction_type: 'item_use_on_entity',
      actions: [],
      transaction_data: {
        entity_runtime_id: BigInt(target.runtimeId), action_type: 'attack', hotbar_slot: 0, hand: 'main_hand',
        held_item: this.emptyItem(), player_pos: this.state.position, click_pos: target.position
      }
    } })
    return `attack sent to ${target.username || target.type}`
  }

  startCombat (filter = null, lowHealth = 0) {
    const s = this.state
    const t = this.nearestEntity(filter, { includePlayers: Boolean(filter) })
    if (!t) return filter ? `no entity matching "${filter}" known` : 'no entity known to fight'
    s.follow = false
    s.moveDir = null
    s.combat = { targetId: t.runtimeId, targetType: t.type, startedAt: Date.now(), lastAttackAt: 0, attacks: 0, reach: 3.0, lowHealth }
    log('[bot] combat start vs', t.type, 'id=', t.runtimeId, 'distance=', t.distance.toFixed(1))
    return `combat started vs ${t.username || t.type} (distance ${t.distance.toFixed(1)})`
  }

  dragonStatus () {
    const list = this.entityList()
    const pick = (re) => list.filter(e => re.test(e.type))
    return {
      dragon: pick(/ender_dragon/),
      crystals: pick(/ender_crystal/),
      endermen: pick(/enderman/).length,
      nearestEnderman: pick(/enderman/)[0] || null,
      health: this.state.health,
      hunger: this.state.hunger,
      combat: this.state.combat,
      lastCombatResult: this.state.lastCombatResult
    }
  }

  lookAt (target) {
    const s = this.state
    const dx = target.x - s.position.x
    const dy = target.y - s.position.y
    const dz = target.z - s.position.z
    s.yaw = Math.atan2(-dx, dz) * 180 / Math.PI
    s.pitch = -Math.atan2(dy, Math.hypot(dx, dz)) * 180 / Math.PI
    this.sendAuthInput([], { x: 0, z: 0 }, { x: 0, y: 0, z: 0 })
    return `looking yaw=${s.yaw.toFixed(1)} pitch=${s.pitch.toFixed(1)}`
  }

  doAttack (filter = null) {
    if (filter) {
      const e = this.nearestEntity(filter, { includePlayers: true })
      if (!e) { this.doSwing(); return `swing sent (no entity matching "${filter}")` }
      return this.attackEntity(e)
    }
    const t = this.nearestOther()
    if (t) return this.attackEntity({ runtimeId: t.id, username: t.username, type: 'player', position: t.position })
    const e = this.nearestEntity()
    if (e) return this.attackEntity(e)
    this.doSwing()
    return 'swing sent (no target in range to attack)'
  }

  doDig () {
    const pos = this.blockInFront(0)
    const send = (action) => this.client.queue('player_action', {
      runtime_entity_id: this.state.runtimeId ?? 0n, action, position: pos, result_position: pos, face: 1
    })
    send('start_break')
    setTimeout(() => send('continue_break'), 300)
    setTimeout(() => { send('stop_break'); send('predict_break') }, 700)
    return `digging block at ${pos.x},${pos.y},${pos.z}`
  }

  doPlace () {
    const pos = this.blockInFront(-1)
    this.client.queue('inventory_transaction', { transaction: {
      legacy: { legacy_request_id: 0 },
      transaction_type: 'item_use',
      actions: [],
      transaction_data: {
        action_type: 'click_block', trigger_type: 'player_input', block_position: pos, face: 1,
        hotbar_slot: 0, hand: 'main_hand', held_item: this.emptyItem(),
        player_pos: this.state.position, click_pos: { x: 0.5, y: 1, z: 0.5 },
        block_runtime_id: 0, client_prediction: 'success', client_cooldown_state: 'off'
      }
    } })
    return `place sent on block ${pos.x},${pos.y},${pos.z} (needs a block item in hotbar slot 0)`
  }

  handleCommand (raw) {
    const s = this.state
    const line = String(raw || '').trim()
    log('[control] command:', line)
    if (!s.spawned && line !== 'status' && line !== 'quit') return 'not spawned yet'
    if (line === 'jump') return this.doJump()
    if (line.startsWith('chat ')) { this.sendChat(line.slice(5)); return 'chat sent' }
    if (line === 'follow start') { s.follow = true; return 'follow started' }
    if (line === 'follow stop') { s.follow = false; return 'follow stopped' }
    const move = line.match(/^move (forward|back|left|right)(?: ([0-9.]+))?$/)
    if (move) {
      s.moveDir = move[1]
      s.moveUntil = Date.now() + Number(move[2] || 1) * 1000
      return `moving ${move[1]} for ${move[2] || 1}s`
    }
    if (line === 'stop') { s.moveDir = null; s.follow = false; s.combat = null; s.fleeUntil = 0; return 'stopped' }
    if (line === 'look player' || line === 'lookat player') {
      const t = this.nearestOther()
      return t ? this.lookAt(t.position) : 'no other player known'
    }
    const look = line.match(/^look (-?[0-9.]+) (-?[0-9.]+)$/)
    if (look) { s.yaw = Number(look[1]); s.pitch = Number(look[2]); this.sendAuthInput([], { x: 0, z: 0 }, { x: 0, y: 0, z: 0 }); return `yaw=${s.yaw} pitch=${s.pitch}` }
    if (line === 'sneak on') { s.sneak = true; return 'sneak on' }
    if (line === 'sneak off') { s.sneak = false; return 'sneak off' }
    if (line === 'sprint on') { s.sprint = true; return 'sprint on' }
    if (line === 'sprint off') { s.sprint = false; return 'sprint off' }
    if (line === 'swing') return this.doSwing()
    if (line === 'attack') return this.doAttack()
    const attackFilter = line.match(/^attack (\S+)$/)
    if (attackFilter) return this.doAttack(attackFilter[1])
    if (line === 'entities') return JSON.stringify(this.entityList())
    const entitiesFilter = line.match(/^entities (\S+)$/)
    if (entitiesFilter) return JSON.stringify(this.entityList(entitiesFilter[1]))
    if (line === 'combat stop') { s.combat = null; return 'combat stopped' }
    const combatStart = line.match(/^combat start(?: (\S+))?(?: ([0-9.]+))?$/)
    if (combatStart) return this.startCombat(combatStart[1] || null, Number(combatStart[2] || 0))
    const flee = line.match(/^flee(?: ([0-9.]+))?$/)
    if (flee) {
      const threat = (s.combat && s.entities.get(s.combat.targetId)) || this.nearestEntity()
      if (!threat) return 'nothing to flee from'
      s.fleeFromId = threat.runtimeId
      s.fleeUntil = Date.now() + Number(flee[1] || 3) * 1000
      s.combat = null
      return `fleeing from ${threat.type} for ${flee[1] || 3}s`
    }
    if (line === 'dragon' || line === 'dragon status') return JSON.stringify(this.dragonStatus())
    if (line === 'dig') return this.doDig()
    if (line === 'place') return this.doPlace()
    if (line === 'status') return JSON.stringify(this.status())
    if (line === 'quit') { if (this.onQuit) setTimeout(() => this.onQuit(), 100); return 'quitting (disconnect)' }
    return 'unknown command (jump | chat <text> | move forward/back/left/right [sec] | stop | follow start/stop | look player | look <yaw> <pitch> | sneak on/off | sprint on/off | swing | attack [filter] | entities [filter] | combat start [filter] [lowHealth] | combat stop | flee [sec] | dragon | dig | place | status | quit)'
  }

  status () {
    const s = this.state
    return {
      spawned: s.spawned,
      position: s.position,
      groundY: s.groundY,
      jumping: s.jumping,
      follow: s.follow,
      sneak: s.sneak,
      sprint: s.sprint,
      moveDir: s.moveDir,
      yaw: s.yaw,
      pitch: s.pitch,
      health: s.health,
      hunger: s.hunger,
      combat: s.combat,
      lastCombatResult: s.lastCombatResult,
      entities: this.entityList().slice(0, 20),
      others: [...s.others.values()],
      lastChatEcho: s.lastChatEcho,
      lastChatFrom: s.lastChatFrom,
      corrections: s.corrections
    }
  }
}

module.exports = { BotCore }
