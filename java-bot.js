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
//   flee [sec] | dragon | dig | place | chop [n]/tree [n] |
//   mine [stone] [n] | mine iron [n] (cave/exposed iron ore hunt) |
//   scout village-lava [minutes] [radius] | scout scan | status | quit
// Java extras: goto <x> <y> <z> | pillar [n] | inventory | equip <name> | eat
// Combat/attack only target hostile mobs; players are never attacked.
// Standing defence auto-engages hostiles attacking/closing on the
// user or bot, chases beyond 5 blocks, then returns and follows.
//
// Human-input discipline: the bot only acts through the same inputs a
// person has -- W/A/S/D, Space, Shift, Q (drop), F (swap hands),
// T + Enter (chat), mouse look, left click (attack/dig the cursor
// target), right click (use/place on the cursor target), middle click
// (pick block), number/inventory mouse clicks for hotbar & crafting.
// Coordinates from block/entity data are only used to decide where to
// walk (WASD) and where to point the mouse; the click itself always
// lands on whatever the cursor is actually on, with occlusion checks.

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
const PVP_USERNAME = '.renmaru0318'
function isPvPTarget (e) {
  return Boolean(e && e.type === 'player' && ['renmaru0318', PVP_USERNAME].includes(String(e.username || '')))
}

const RANGED_HOSTILE = new Set([
  'skeleton', 'stray', 'bogged', 'pillager', 'witch', 'blaze', 'ghast',
  'guardian', 'elder_guardian', 'shulker', 'breeze', 'evoker', 'illusioner'
])

// Standing defence rule: engage a hostile that is attacking or
// closing on renren / the bot, including a spider that has backed
// off a little, but do not hunt unrelated mobs across the map.
// Candidates carry distances to bot/user and closing speed (blocks/s,
// positive = getting closer) computed from entity position history.
function defenseThreatScore (c) {
  if (!c || c.type === 'player' || !HOSTILE.has(c.name)) return -Infinity
  const nearest = Math.min(c.distanceToBot ?? Infinity, c.distanceToUser ?? Infinity)
  if (!Number.isFinite(nearest) || nearest > 18) return -Infinity
  const closing = Math.max(c.closingToBot || 0, c.closingToUser || 0)
  const ranged = RANGED_HOSTILE.has(c.name)
  const imminent = nearest <= 7.5
  const approaching = closing > 0.35 && nearest <= 16
  const rangedThreat = ranged && nearest <= 16 && (closing > 0.1 || c.recentDamage || c.arrowNear)
  const creeperThreat = c.name === 'creeper' && nearest <= 10
  // Endermen are neutral until provoked: only step in when very close
  // or clearly closing/damaging, rather than staring one down far away.
  if (c.name === 'enderman' && !(nearest <= 5 || c.recentDamage || (closing > 1 && nearest <= 9))) {
    return -Infinity
  }
  if (!(imminent || approaching || rangedThreat || creeperThreat || c.recentDamage)) return -Infinity
  let score = 40 - nearest * 1.6 + Math.min(8, closing * 2)
  if ((c.distanceToUser ?? Infinity) <= 7.5) score += 8 // protect renren first
  if (c.name === 'creeper') score += 5
  if (ranged) score += 2
  if (c.recentDamage) score += 10
  return score
}

function selectDefenseThreat (candidates) {
  let best = null
  let bestScore = -Infinity
  for (const c of candidates || []) {
    const score = defenseThreatScore(c)
    if (score > bestScore) { bestScore = score; best = c }
  }
  return best ? { ...best, score: bestScore } : null
}

// Gatherable ores: block names, drop item, minimum pickaxe rank
// (1 wooden, 2 stone, 3 iron) so a too-weak tool never wastes a drop.
const ORES = {
  iron: { key: 'iron', label: '鉄', blocks: ['iron_ore', 'deepslate_iron_ore'], dropRe: /^raw_iron$/, minRank: 2, defaultCount: 8 },
  coal: { key: 'coal', label: '石炭', blocks: ['coal_ore', 'deepslate_coal_ore'], dropRe: /^coal$/, minRank: 1, defaultCount: 16 },
  copper: { key: 'copper', label: '銅', blocks: ['copper_ore', 'deepslate_copper_ore'], dropRe: /^raw_copper$/, minRank: 2, defaultCount: 8 },
  gold: { key: 'gold', label: '金', blocks: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'], dropRe: /^raw_gold$/, minRank: 3, defaultCount: 4 },
  redstone: { key: 'redstone', label: 'レッドストーン', blocks: ['redstone_ore', 'deepslate_redstone_ore'], dropRe: /^redstone$/, minRank: 3, defaultCount: 16 },
  lapis: { key: 'lapis', label: 'ラピスラズリ', blocks: ['lapis_ore', 'deepslate_lapis_ore'], dropRe: /^lapis_lazuli$/, minRank: 2, defaultCount: 16 },
  diamond: { key: 'diamond', label: 'ダイヤ', blocks: ['diamond_ore', 'deepslate_diamond_ore'], dropRe: /^diamond$/, minRank: 3, defaultCount: 3 },
  emerald: { key: 'emerald', label: 'エメラルド', blocks: ['emerald_ore', 'deepslate_emerald_ore'], dropRe: /^emerald$/, minRank: 3, defaultCount: 2 }
}

// --- Scout evidence helpers -------------------------------------------
// Loaded-chunk data may be scanned, but movement/actions still use the
// virtual key/mouse model. A village needs several independent kinds of
// evidence; a lava lake needs a broad surface cluster, not one block or
// an underground pool.
function scoutDirection (from, to) {
  const dx = to.x - from.x
  const dz = to.z - from.z
  const distance = Math.hypot(dx, dz)
  if (distance < 1) return { label: 'すぐ近く', distance: Math.round(distance) }
  const dirs = ['北', '北東', '東', '南東', '南', '南西', '西', '北西']
  // Minecraft: north=-Z, east=+X.
  const idx = Math.round(Math.atan2(dx, -dz) / (Math.PI / 4) + 8) % 8
  return { label: dirs[idx], distance: Math.round(distance) }
}

function clusterSurfaceLava (positions) {
  const key = p => `${p.x},${p.y},${p.z}`
  const remaining = new Map((positions || []).map(p => [key(p), p]))
  const clusters = []
  while (remaining.size) {
    const first = remaining.values().next().value
    remaining.delete(key(first))
    const queue = [first]
    const cluster = []
    while (queue.length) {
      const p = queue.pop()
      cluster.push(p)
      for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
        if (!dx && !dz) continue
        for (let dy = -1; dy <= 1; dy++) {
          const q = remaining.get(`${p.x + dx},${p.y + dy},${p.z + dz}`)
          if (q) { remaining.delete(key(q)); queue.push(q) }
        }
      }
    }
    const xs = cluster.map(p => p.x); const ys = cluster.map(p => p.y); const zs = cluster.map(p => p.z)
    const width = Math.max(...xs) - Math.min(...xs) + 1
    const depth = Math.max(...zs) - Math.min(...zs) + 1
    clusters.push({
      positions: cluster,
      count: cluster.length,
      width,
      depth,
      center: {
        x: Math.round(xs.reduce((a, b) => a + b, 0) / cluster.length),
        y: Math.round(ys.reduce((a, b) => a + b, 0) / cluster.length),
        z: Math.round(zs.reduce((a, b) => a + b, 0) / cluster.length)
      }
    })
  }
  return clusters.sort((a, b) => b.count - a.count)
}

function evaluateVillageEvidence (evidence = {}) {
  const groups = {
    villagers: evidence.villagers || [],
    ironGolems: evidence.ironGolems || [],
    bells: evidence.bells || [],
    workstations: evidence.workstations || [],
    beds: evidence.beds || [],
    farms: evidence.farms || [],
    hay: evidence.hay || [],
    houses: evidence.houses || []
  }
  const candidates = [
    ...groups.villagers, ...groups.bells, ...groups.workstations,
    ...groups.farms, ...groups.beds, ...groups.ironGolems
  ]
  let best = null
  for (const center of candidates) {
    const near = {}
    for (const [name, list] of Object.entries(groups)) {
      near[name] = list.filter(p => Math.hypot(p.x - center.x, p.z - center.z) <= 40 &&
        Math.abs(p.y - center.y) <= 24)
    }
    const categories = ['bells', 'workstations', 'beds', 'farms', 'hay', 'houses']
      .filter(name => near[name].length > 0)
    const score = near.villagers.length * 5 + near.ironGolems.length * 3 +
      near.bells.length * 6 + categories.length * 2 +
      Math.min(6, near.workstations.length) + Math.min(6, near.farms.length / 4)
    const isVillage =
      (near.villagers.length >= 2 && categories.length >= 1) ||
      (near.villagers.length >= 1 && (near.bells.length >= 1 || categories.length >= 2)) ||
      (near.bells.length >= 1 && categories.length >= 3) ||
      (categories.length >= 4 && near.workstations.length >= 1 &&
        near.farms.length >= 1 && (near.beds.length >= 1 || near.houses.length >= 2))
    if (!best || score > best.score) best = { center, near, categories, score, isVillage }
  }
  if (!best || !best.isVillage) return null
  const representative = best.near.bells[0] || best.near.villagers[0] || best.center
  return {
    center: {
      x: Math.round(representative.x),
      y: Math.round(representative.y),
      z: Math.round(representative.z)
    },
    counts: Object.fromEntries(Object.entries(best.near).map(([k, v]) => [k, v.length])),
    categories: best.categories,
    score: Math.round(best.score * 10) / 10
  }
}

// --- Local walk pathfinding -------------------------------------------
// A* over loaded blocks only decides where to point the mouse and which
// WASD/Space keys to press. It never teleports or edits the world.
// Drops are capped at 3 blocks (no fall damage), lava/fire/cactus are
// rejected, leaves are allowed but penalised so the bot prefers ground.
function findWalkPath (blockAt, start, goal, maxNodes = 7000) {
  const passableNames = new Set([
    'air', 'cave_air', 'water', 'grass', 'short_grass', 'tall_grass',
    'fern', 'large_fern', 'dead_bush', 'snow', 'vine', 'ladder',
    'seagrass', 'tall_seagrass', 'kelp', 'kelp_plant', 'sugar_cane',
    'dandelion', 'poppy', 'blue_orchid', 'allium', 'azure_bluet',
    'red_tulip', 'orange_tulip', 'white_tulip', 'pink_tulip',
    'oxeye_daisy', 'cornflower', 'lily_of_the_valley', 'wither_rose',
    'sunflower', 'lilac', 'rose_bush', 'peony', 'torch', 'wall_torch'
  ])
  const hazardNames = new Set([
    'lava', 'fire', 'soul_fire', 'magma_block', 'cactus',
    'sweet_berry_bush', 'powder_snow', 'campfire', 'soul_campfire'
  ])
  const at = (x, y, z) => {
    try { return blockAt({ x, y, z }) } catch { return null }
  }
  const passable = b => Boolean(b && (passableNames.has(b.name) ||
    b.boundingBox === 'empty') && !hazardNames.has(b.name))
  const solid = b => Boolean(b && b.boundingBox === 'block' &&
    !hazardNames.has(b.name))
  const landing = (x, z, currentY) => {
    for (let y = currentY + 1; y >= currentY - 3; y--) {
      const feet = at(x, y, z)
      const head = at(x, y + 1, z)
      const below = at(x, y - 1, z)
      if (!feet || !head || !below) continue
      if (hazardNames.has(feet.name) || hazardNames.has(head.name) ||
          hazardNames.has(below.name)) continue
      if (passable(feet) && passable(head) &&
          (solid(below) || feet.name === 'water')) {
        return { x, y, z, support: below.name, water: feet.name === 'water' }
      }
    }
    return null
  }
  const startNode = {
    x: Math.floor(start.x), y: Math.floor(start.y), z: Math.floor(start.z),
    support: at(Math.floor(start.x), Math.floor(start.y) - 1, Math.floor(start.z))?.name || null,
    water: false
  }
  let goalX = Math.floor(goal.x); let goalZ = Math.floor(goal.z)
  const goalY = Math.floor(goal.y)
  const flatToGoal = Math.hypot(goalX - startNode.x, goalZ - startNode.z)
  if (flatToGoal > 56) {
    const scale = 56 / flatToGoal
    goalX = Math.floor(startNode.x + (goalX - startNode.x) * scale)
    goalZ = Math.floor(startNode.z + (goalZ - startNode.z) * scale)
  }
  const heuristic = n => Math.hypot(goalX - n.x, goalZ - n.z) +
    Math.abs(goalY - n.y) * 0.45
  const key = n => `${n.x},${n.y},${n.z}`
  const open = [{ node: startNode, g: 0, f: heuristic(startNode), parent: null }]
  const best = new Map([[key(startNode), 0]])
  let explored = 0
  while (open.length && explored < maxNodes) {
    let bestIndex = 0
    for (let i = 1; i < open.length; i++) if (open[i].f < open[bestIndex].f) bestIndex = i
    const current = open.splice(bestIndex, 1)[0]
    explored++
    const n = current.node
    if (Math.hypot(goalX - n.x, goalZ - n.z) <= 2 &&
        Math.abs(goalY - n.y) <= 4) {
      const path = []
      for (let cur = current; cur?.parent; cur = cur.parent) path.push(cur.node)
      path.reverse()
      // Drop collinear middle nodes so steering looks ahead smoothly.
      const smooth = []
      for (const node of path) {
        smooth.push(node)
        while (smooth.length >= 3) {
          const a = smooth[smooth.length - 3]
          const b = smooth[smooth.length - 2]
          const c = smooth[smooth.length - 1]
          const collinear = a.y === b.y && b.y === c.y &&
            Math.sign(b.x - a.x) === Math.sign(c.x - b.x) &&
            Math.sign(b.z - a.z) === Math.sign(c.z - b.z)
          if (!collinear) break
          smooth.splice(smooth.length - 2, 1)
        }
      }
      return smooth
    }
    for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
      if (!dx && !dz) continue
      const next = landing(n.x + dx, n.z + dz, n.y)
      if (!next) continue
      if (dx && dz) {
        // No cutting corners through a wall/tree trunk.
        if (!landing(n.x + dx, n.z, n.y) || !landing(n.x, n.z + dz, n.y)) continue
      }
      let cost = Math.hypot(dx, dz)
      if (next.y > n.y) cost += 1.1
      if (next.y < n.y) cost += (n.y - next.y) * 0.45
      if (/_leaves$/.test(next.support || '')) cost += 2.4
      if (next.water) cost += 3
      const g = current.g + cost
      const k = key(next)
      if (best.has(k) && best.get(k) <= g) continue
      best.set(k, g)
      open.push({ node: next, g, f: g + heuristic(next), parent: current })
    }
  }
  return null
}

// Fast, smooth mouse flick: update every 25ms with ease-out cubic
// (quick at first, gently settling at the end). A half-turn takes
// about 280ms; ordinary turns are roughly 150-220ms, and tiny
// corrections finish almost immediately instead of lingering.
function lookTurnPlan (angle, speedHint = 0.14) {
  const a = Math.max(0, Number(angle) || 0)
  if (a < 0.02) return { durationMs: 0, frameMs: 25, steps: 0 }
  let durationMs = a < 0.15 ? 50 : 120 + a * 51
  if (speedHint >= 0.5) durationMs *= 0.85
  durationMs = Math.round(Math.max(50, Math.min(280, durationMs)))
  const frameMs = 25
  return { durationMs, frameMs, steps: Math.max(1, Math.ceil(durationMs / frameMs)) }
}

function easeOutCubic (t) {
  const x = Math.max(0, Math.min(1, t))
  return 1 - Math.pow(1 - x, 3)
}

// Dropped-item identity lives in entity metadata. Prismarine Entity
// exposes it as getDroppedItem(), returning a prismarine-item with
// name/count. Keep a narrow metadata fallback for protocol versions
// where that helper returns null, but never expose raw metadata/NBT.
function droppedItemInfo (entity, registry) {
  if (!entity || !['item', 'Item', 'item_stack'].includes(entity.name)) return null
  let item = null
  try {
    if (typeof entity.getDroppedItem === 'function') item = entity.getDroppedItem()
  } catch {}
  if (!item && Array.isArray(entity.metadata)) {
    for (let i = entity.metadata.length - 1; i >= 0; i--) {
      const value = entity.metadata[i]
      if (!value || typeof value !== 'object') continue
      if (value.name || value.itemId != null || value.itemCount != null ||
          (value.type != null && value.count != null)) {
        item = value
        break
      }
    }
  }
  if (!item) return null
  const type = item.type ?? item.itemId ?? item.id ?? null
  const byId = type != null ? registry?.itemsById?.[type] : null
  const name = item.name || byId?.name || null
  if (!name) return null
  const rawCount = Number(item.count ?? item.itemCount ?? 1)
  return {
    name,
    displayName: item.displayName || byId?.displayName || null,
    count: Number.isFinite(rawCount) && rawCount > 0 ? Math.floor(rawCount) : 1,
    type: type != null && Number.isFinite(Number(type)) ? Number(type) : null
  }
}


// Blocks that are safe to spend as a temporary step under our feet.
// Prefer cheap/full blocks; never spend a workstation, bed, chest,
// falling sand/gravel, TNT, or a partial decoration such as leaf
// litter. Cobblestone is deliberately late in the order so an escape
// does not casually eat material reserved for tools/furnaces, but it
// is still used when nothing cheaper is available.
function pillarItemRank (name) {
  const n = String(name || '')
  if (/^(dirt|coarse_dirt|rooted_dirt|mud)$/.test(n)) return 0
  if (/^(netherrack|end_stone|andesite|diorite|granite|tuff|deepslate|stone)$/.test(n)) return 1
  if (/_planks$/.test(n)) return 2
  if (/(_log|_stem|_wood|_hyphae)$/.test(n)) return 3
  if (/^(cobblestone|cobbled_deepslate|mossy_cobblestone)$/.test(n)) return 4
  if (/^(blackstone|basalt|smooth_basalt|bricks|stone_bricks|deepslate_bricks|deepslate_tiles|mud_bricks|packed_mud)$/.test(n)) return 5
  if (/(_terracotta|_concrete|_wool)$/.test(n) && !/_powder$/.test(n)) return 6
  if (/^(obsidian|crying_obsidian|bedrock)$/.test(n)) return 7
  return -1
}

function choosePillarItem (items) {
  return [...(items || [])]
    .filter(i => i && i.count > 0 && pillarItemRank(i.name) >= 0)
    .sort((a, b) => pillarItemRank(a.name) - pillarItemRank(b.name) || b.count - a.count)[0] || null
}

// Decision helper kept pure for tests: pillaring is for a real height
// gap nearby after ordinary walking has stalled / found no route, not
// for every one-block step (Space alone handles those).
function shouldPillar ({ vertical = 0, flat = Infinity, stalled = false, noPath = false, attempts = 0, hasBlock = false } = {}) {
  return Boolean(hasBlock && attempts < 8 && vertical > 1.25 && flat < 8 && (stalled || noPath || flat < 3))
}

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
    this.openWindow = null
    this.windowOpen = false // while a window is open, follow must not approach
    this.detour = null // { side:'left'|'right', until, tries }
    this.lastMovePos = null
    this.lastMoveAt = 0
    this.diag = [] // recent connection events for /status debugging
    this.manualDisconnect = false
    this.reconnectTimer = null
    this.reconnects = 0
    this.safetyTimer = null
    this.inWater = false
    this.wantFollow = false // resume follow after death/reconnect
    this.lastKnockback = null
    this.eating = false
    this.lastAction = null
    this.actionGen = 0 // bumped by each new instruction: latest wins
    this._lastBotChat = null
    this._lastBotChatAt = 0
    this._chatQueue = [] // FIFO; ack/report must not overwrite each other
    this._chatTimer = null
    this.instructionSeq = 0
    this.activeInstruction = null // {id, command, ack, report, retries}
    this.pendingInstruction = null // newest instruction wins, never dropped
    this.instructionRunner = false
    this.suppressFollowDepth = 0 // composite tasks own movement until done
    this.navigationDepth = 0 // doGoto owns WASD; follow must not clear W
    this.focusDepth = 0 // >0 while aiming/acting: follow must not look at user
    this.combatBusy = false
    this.scout = null // live village/lava-lake exploration state for /status
    this.followGen = 0
    this.followLoopRunning = false
    this.followMoving = false // hysteresis: start >3.2, stop <2.4
    this.lastJumpAt = 0
    this.lookGen = 0 // newest look animation wins; older ones stop
    this.lastLookAt = 0
    this.lastLookPoint = null
    this.lookStats = { calls: 0, turns: 0, skipped: 0 }
    this.recentDrops = [] // [{x,y,z,at}] do not pick these back up
    this.pillarBusy = false
    this.lastPillarAt = 0
    this.defenseEnabled = true // standing rule: protect renren + bot
    this.defenseBusy = false
    this.defenseSuppressedUntil = 0
    this.entityHistory = new Map() // id -> {x,y,z,at,dBot,dUser}
    this.lastHealth = null
    this.lastDamageAt = 0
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
    this.manualDisconnect = false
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
          const before = bot.entity.position.clone()
          bot.entity.velocity.set(packet.velocity.x, packet.velocity.y, packet.velocity.z)
          const kb = {
            at: Date.now(),
            velocity: { x: round1(packet.velocity.x * 100) / 100, y: round1(packet.velocity.y * 100) / 100, z: round1(packet.velocity.z * 100) / 100 },
            from: roundPos(before), moved: null
          }
          this.lastKnockback = kb
          setTimeout(() => {
            try { kb.moved = round1(bot.entity.position.distanceTo(before)); kb.to = roundPos(bot.entity.position) } catch {}
          }, 600)
        }
      })
    } catch (e) { this.note('velocity hook failed: ' + e.message) }
    bot.once('login', () => this.note(`login ok version=${bot.version}`))
    bot.on('windowOpen', (window) => {
      this.openWindow = window
      this.windowOpen = true
      // Opening a table/chest: stay put, do not walk toward the user.
      this.holdKey('w', false); this.holdKey('ctrl', false); this.holdKey('space', false)
    })
    bot.on('windowClose', () => { this.openWindow = null; this.windowOpen = false })

    bot.on('spawn', () => {
      const first = this.phase !== 'spawned'
      this.phase = 'spawned'
      this.spawnedAt = Date.now()
      log('[java] SPAWNED at', JSON.stringify(bot.entity?.position), 'version=', bot.version)
      this.startSafety()
      if (first) setTimeout(() => this.botChat('こんにちは！Museだよ✨'), 800)
      // An instruction received while dead/connecting is kept and run
      // as soon as the body is back, instead of vanishing.
      if (this.pendingInstruction) {
        setTimeout(() => this.runInstructionQueue().catch(e => log('[java] queued instruction error', e.message)), 900)
      } else if (this.wantFollow && !this.follow) {
        setTimeout(() => { if (this.spawned && !this.pendingInstruction && !this.activeInstruction) this.startFollow() }, 1200)
      }
    })
    bot.on('chat', (from, message) => {
      log('[java] chat:', from, message)
      const entry = { from, message, at: Date.now() }
      this.chatHistory.push(entry)
      if (this.chatHistory.length > 20) this.chatHistory.splice(0, this.chatHistory.length - 20)
      if (from === name) this.lastChatEcho = message
      else {
        this.lastChatFrom = entry
        this.handleChatInstruction(from, message).catch(e => log('[java] chat instruction error', e.message))
      }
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
      // Death interrupts the body, not the user's instruction. If no
      // newer instruction replaced it, retry the same job after
      // respawn (preparation restarts from the empty inventory).
      const active = this.activeInstruction
      if (active && !this.pendingInstruction && active.retries < 2 &&
          !/^(stop|follow stop|quit|sleep)$/.test(active.command)) {
        active.retries++
        this.pendingInstruction = active
        this.cancelCurrent('died; instruction kept for respawn')
      }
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
      const wasFollowing = this.follow
      if (this.activeInstruction && !this.pendingInstruction && this.activeInstruction.retries < 2) {
        this.activeInstruction.retries++
        this.pendingInstruction = this.activeInstruction
      }
      this.clearTimers()
      if (wasFollowing) this.wantFollow = true
      if (this.bot === bot) this.bot = null
      // Auto-reconnect (server restart / network drop), unless quit was manual.
      if (!this.manualDisconnect && this.target && !this.reconnectTimer) {
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null
          if (!this.manualDisconnect && !this.spawned && this.target) {
            this.reconnects++
            this.note(`auto-reconnect #${this.reconnects}`)
            try { this.connect(this.target) } catch (e) { this.note('reconnect failed ' + e.message) }
          }
        }, 6000)
      }
    })
    return { ok: true, phase: this.phase, target: this.target }
  }

  disconnect (reason = 'disconnect') {
    this.manualDisconnect = true
    this.wantFollow = false
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    log('[java] disconnect:', reason)
    this.clearTimers()
    try { this.bot && this.bot.quit() } catch {}
    this.bot = null
    this.phase = 'disconnected'
    return { ok: true, phase: this.phase }
  }

  clearTimers () {
    if (this.safetyTimer) { clearInterval(this.safetyTimer); this.safetyTimer = null }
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
    // Release every virtual key.
    for (const k of ['w', 'a', 's', 'd', 'space', 'shift', 'ctrl']) this.keyUp(k)
  }

  // --- Human keyboard / mouse input layer ------------------------------
  // key: w/a/s/d = move, space = jump/swim up, shift = sneak,
  // ctrl = sprint (double-W equivalent), q = drop one held item,
  // f = swap hands, t+enter = chat. Mouse: look + left/right/middle.
  keyDown (key) {
    const map = { w: 'forward', a: 'left', s: 'back', d: 'right', space: 'jump', shift: 'sneak', ctrl: 'sprint' }
    const c = map[String(key).toLowerCase()]
    if (c) this.setControl(c, true)
    return Boolean(c)
  }

  keyUp (key) {
    const map = { w: 'forward', a: 'left', s: 'back', d: 'right', space: 'jump', shift: 'sneak', ctrl: 'sprint' }
    const c = map[String(key).toLowerCase()]
    if (c) this.setControl(c, false)
    return Boolean(c)
  }

  // Hold/release a virtual key. ALL movement/sneak/sprint in this bot
  // goes through here: data decides, then the virtual key is pressed --
  // never a direct "execute sneak/move" call.
  holdKey (key, on) { return on ? this.keyDown(key) : this.keyUp(key) }

  releaseAllKeys () { for (const k of ['w', 'a', 's', 'd', 'space', 'shift', 'ctrl']) this.keyUp(k) }

  // Mouse click inside an open window (inventory / crafting table):
  // button 0 = left, 1 = right, mode 1 = shift-click. Crafting is
  // done exactly like a player: right-click table to open, then move
  // the mouse and click slots.
  async mouseClickSlot (slot, button = 0, mode = 0) {
    await this.bot.clickWindow(slot, button, mode)
  }

  // Select an item into the hand: hotbar number key / inventory mouse,
  // as a player would. (mineflayer equip = that input, no teleporting
  // items into the hand from elsewhere.)
  async selectItem (item, dest = 'hand') { await this.bot.equip(item, dest) }

  // Hold right click (eat / draw bow / shield).
  async holdRightClick (ms) {
    this.bot.activateItem()
    if (ms) { await sleep(ms); try { this.bot.deactivateItem() } catch {} }
  }

  releaseRightClick () { try { this.bot.deactivateItem() } catch {} }

  // Esc: close the open window.
  pressEsc () { try { this.openWindow && this.bot.closeWindow(this.openWindow) } catch {} }

  async tapKey (key, ms = 250) {
    const k = String(key).toLowerCase()
    if (k === 'q') { // Q: drop one of the held item
      const held = this.bot.heldItem
      if (!held) return 'Q: nothing in hand'
      await this.bot.toss(held.type, null, 1)
      return `Q: dropped 1 ${held.name}`
    }
    if (k === 'f') return 'F: ' + (await this.doSwapHands())
    if (!this.keyDown(k)) return `unknown key ${key}`
    await sleep(ms)
    this.keyUp(k)
    return `key ${k} for ${ms}ms`
  }

  // T opens chat, Enter sends it.
  typeChat (text) { this.botChat(text); return `T+Enter: ${text}` }

  // Mouse move: point the view (yaw/pitch in radians).
  async mouseLook (yaw, pitch) { await this.bot.look(yaw, pitch, true); return 'mouse look' }

  // Left click: attack the entity under the cursor, else dig the block
  // under the cursor. Nothing else is ever hit.
  async leftClick () {
    let e = null
    try { e = this.bot.entityAtCursor(4) } catch {}
    if (e && e.type !== 'player') { this.bot.attack(e); return `left click: attacked ${e.name}` }
    const block = this.cursorBlock(4.5)
    if (!block) { try { this.bot.swingArm() } catch {}; return 'left click: nothing under cursor' }
    if (await this.digVisible(block)) return `left click: dug ${block.name}`
    return `left click: cursor not on ${block.name}, nothing dug`
  }

  // Right click: use the block under the cursor if it is usable,
  // otherwise place the held block against its face / use held item.
  async rightClick () {
    const block = this.cursorBlock(4.5)
    const usable = block && /crafting_table|chest|barrel|shulker|_door|trapdoor|fence_gate|_bed|furnace|anvil|lever|_button/.test(block.name)
    if (usable) {
      const ok = await this.activateVisible(block, async (b) => {
        if (/chest|barrel|shulker/.test(b.name)) this.openWindow = await this.bot.openChest(b)
        else if (/_bed$/.test(b.name)) await this.bot.sleep(b)
        else if (/crafting_table|furnace|anvil/.test(b.name)) this.openWindow = await this.bot.openBlock(b)
        else await this.bot.activateBlock(b)
        if (this.openWindow) this.windowOpen = true
      })
      return ok ? `right click: used ${block.name}` : 'right click: occluded, nothing used'
    }
    if (block && this.bot.heldItem) {
      const face = block.face != null ? faceVector(block.face) : null
      if (face && await this.placeVisible(block, face)) return `right click: placed ${this.bot.heldItem.name}`
      return 'right click: could not place on cursor face'
    }
    this.holdRightClick(400).catch(() => {})
    return 'right click: used held item'
  }

  // Middle click: pick the block under the cursor into the hand
  // (from inventory, like a player; no creative give).
  async middleClick () {
    const block = this.cursorBlock(6)
    if (!block) return 'middle click: nothing under cursor'
    const item = this.bot.inventory.items().find(i => i.name === block.name)
    if (!item) return `middle click: ${block.name} not in inventory`
    await this.selectItem(item, 'hand')
    return `middle click: picked ${block.name}`
  }

  entityList (filter) {
    if (!this.bot) return []
    const me = this.bot.entity
    return Object.values(this.bot.entities || {})
      .filter(e => e && e !== me && e.position)
      .map(e => ({ entity: e, droppedItem: droppedItemInfo(e, this.bot.registry) }))
      .filter(({ entity: e, droppedItem }) => !filter ||
        `${e.name || ''} ${e.username || ''} ${e.displayName || ''} ${droppedItem?.name || ''} ${droppedItem?.displayName || ''}`
          .toLowerCase().includes(filter.toLowerCase()))
      .map(({ entity: e, droppedItem }) => ({
        id: e.id,
        type: e.name || e.type || null,
        username: e.username || null,
        position: roundPos(e.position),
        distance: me ? round1(me.position.distanceTo(e.position)) : null,
        health: e.health ?? null,
        sneaking: Boolean(e.crouching || (e.metadata && (e.metadata[0] & 0x02)) || (e.metadata && e.metadata[6] === 5)),
        sprinting: Boolean(e.metadata && (e.metadata[0] & 0x08)),
        pose: e.metadata ? (e.metadata[6] ?? null) : null,
        heldItem: e.heldItem ? e.heldItem.name : null,
        itemName: droppedItem?.name || null,
        itemDisplayName: droppedItem?.displayName || null,
        itemCount: droppedItem?.count ?? null,
        droppedItem
      }))
      .sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9))
  }

  nearbyItems (limit = 20, entities = this.entityList()) {
    return entities
      .filter(e => e.type === 'item' || e.type === 'Item' || e.type === 'item_stack')
      .slice(0, limit)
      .map(e => ({
        id: e.id,
        name: e.itemName,
        displayName: e.itemDisplayName,
        count: e.itemCount,
        position: e.position,
        distance: e.distance
      }))
  }

  nearestEntity (filter, { playersOnly = false, hostileOnly = false, excludePlayers = false, maxDistance = Infinity } = {}) {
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
      if (d <= maxDistance && d < bestDist) { bestDist = d; best = e }
    }
    return best ? { entity: best, distance: bestDist } : null
  }

  // Fast smooth look ("gyuiin"): complete the whole turn in one
  // short eased animation instead of advancing a little on each
  // caller tick. Updates are sent every 25ms; ease-out cubic makes
  // the flick start quickly and settle gently. force=true uses the
  // same motion and guarantees the exact final angle for an action.
  // The legacy maxStep argument is now only a speed hint for urgent
  // combat/flee turns.
  async smoothLookAt (point, force = false, maxStep = 0.14) {
    if (!this.bot || !this.bot.entity) return false
    const eye = this.bot.entity.position.offset(0, this.bot.entity.eyeHeight || 1.62, 0)
    const dx = point.x - eye.x
    const dy = point.y - eye.y
    const dz = point.z - eye.z
    const yaw = Math.atan2(-dx, -dz)
    const pitch = Math.atan2(dy, Math.hypot(dx, dz))
    const startYaw = this.bot.entity.yaw
    const startPitch = this.bot.entity.pitch
    let dyaw = yaw - startYaw
    while (dyaw > Math.PI) dyaw -= Math.PI * 2
    while (dyaw < -Math.PI) dyaw += Math.PI * 2
    const dpitch = pitch - startPitch
    const angle = Math.hypot(dyaw, dpitch)
    this.lookStats.calls++
    if (angle < 0.02) {
      this.lookStats.skipped++
      if (force) await this.bot.look(yaw, pitch, true)
      return true
    }
    // Calm view: small corrections are not worth a visible head move.
    // Force (click/dig/attack aim) still aligns exactly.
    if (!force && angle < 0.14) { this.lookStats.skipped++; return true }
    // Same nearby target again within 800ms: keep the current gaze
    // unless the needed turn is large (target really moved).
    const now = Date.now()
    if (!force && this.lastLookPoint && now - this.lastLookAt < 800 && angle < 0.45 &&
        Math.hypot(point.x - this.lastLookPoint.x, point.y - this.lastLookPoint.y, point.z - this.lastLookPoint.z) < 1.2) {
      this.lookStats.skipped++
      return true
    }
    this.lastLookAt = now
    this.lastLookPoint = { x: point.x, y: point.y, z: point.z }
    this.lookStats.turns++

    const gen = ++this.lookGen
    const plan = lookTurnPlan(angle, maxStep)
    for (let i = 1; i <= plan.steps; i++) {
      if (gen !== this.lookGen || !this.bot?.entity) return false
      const progress = easeOutCubic(i / plan.steps)
      const nyaw = i === plan.steps ? yaw : startYaw + dyaw * progress
      const npitch = i === plan.steps ? pitch : startPitch + dpitch * progress
      await this.bot.look(nyaw, npitch, true)
      if (i < plan.steps) await sleep(plan.frameMs)
    }
    return gen === this.lookGen
  }

  async aimAt (point) {
    // One complete eased flick puts the cursor on the target. Do not
    // repeat smoothLookAt in a loop (that would make aiming drag);
    // downstream cursor/occlusion checks still decide whether the
    // following dig/attack/use click is allowed.
    await this.smoothLookAt(point, true)
    await sleep(40)
  }

  async lookAtEntity (e, force = false) {
    const target = e.position.offset(0, (e.height || 1.8) * 0.85, 0)
    await this.smoothLookAt(target, force)
  }

  // --- Line-of-sight / cursor discipline -------------------------------
  // Never dig/place/use/attack a target that is behind another block,
  // and never act until the cursor is actually on the target. Follow
  // looking at the user is suspended while focusDepth>0 or in combat,
  // so we never fight a zombie behind us while facing the user.
  eyePos () {
    return this.bot.entity.position.offset(0, this.bot.entity.eyeHeight || 1.62, 0)
  }

  raycastFromEye (dir, range) {
    try { return this.bot.world.raycast(this.eyePos(), dir, range) } catch { return null }
  }

  cursorBlock (range = 4.5) {
    const yaw = this.bot.entity.yaw; const pitch = this.bot.entity.pitch
    const Vec3 = require('vec3')
    const dir = new Vec3(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch))
    return this.raycastFromEye(dir.normalize(), range)
  }

  // First block hit on the way to `point`, or null. If it is not the
  // intended block, the intended block is occluded.
  firstBlockToward (point) {
    const eye = this.eyePos()
    const Vec3 = require('vec3')
    const delta = new Vec3(point.x - eye.x, point.y - eye.y, point.z - eye.z)
    const dist = delta.norm()
    if (dist < 0.001) return null
    return this.raycastFromEye(delta.normalize(), dist + 0.05)
  }

  // A point on `block` that is genuinely visible (ray hits this block
  // first), or null when a block in front occludes every sampled point.
  visibleBlockPoint (block) {
    if (!block?.position) return null
    const vals = [0.5, 0.25, 0.75, 0.1, 0.9]
    for (const y of vals) for (const x of vals) for (const z of vals) {
      const pt = block.position.offset(x, y, z)
      const hit = this.firstBlockToward(pt)
      if (hit && hit.position.equals(block.position)) return pt
    }
    return null
  }

  async aimAtBlock (block) {
    const pt = this.visibleBlockPoint(block)
    if (!pt) return false
    this.focusDepth++
    try {
      await this.aimAt(pt)
      const cursor = this.cursorBlock(6)
      if (cursor && cursor.position.equals(block.position)) return true
      // One retry with another visible point (eye-height rounding).
      const pt2 = this.visibleBlockPoint(block)
      if (!pt2) return false
      await this.aimAt(pt2)
      const c2 = this.cursorBlock(6)
      return Boolean(c2 && c2.position.equals(block.position))
    } finally { this.focusDepth-- }
  }

  async digVisible (block) {
    this.focusDepth++
    try {
      if (!(await this.aimAtBlock(block))) return false
      const now = this.bot.blockAt(block.position)
      if (!now || now.name !== block.name) return false
      const cursor = this.cursorBlock(6)
      if (!cursor || !cursor.position.equals(block.position)) return false
      await this.bot.dig(now) // left-click hold on the cursor block
      return true
    } finally { this.focusDepth-- }
  }

  async activateVisible (block, fn) {
    this.focusDepth++
    try {
      if (!(await this.aimAtBlock(block))) return false
      await fn(block)
      return true
    } finally { this.focusDepth-- }
  }

  // Place against a specific face only if that face is what the cursor
  // is on (not a block in front of it).
  async placeVisible (ref, faceVec) {
    const vals = [0.5, 0.3, 0.7, 0.15, 0.85]
    this.focusDepth++
    try {
      for (const a of vals) for (const b of vals) {
        const pt = ref.position.offset(
          faceVec.x !== 0 ? (faceVec.x > 0 ? 1 : 0) : a,
          faceVec.y !== 0 ? (faceVec.y > 0 ? 1 : 0) : a,
          faceVec.z !== 0 ? (faceVec.z > 0 ? 1 : 0) : (faceVec.x !== 0 || faceVec.y !== 0 ? b : a))
        const hit = this.firstBlockToward(pt)
        if (!hit || !hit.position.equals(ref.position)) continue
        await this.aimAt(pt)
        const cursor = this.cursorBlock(6)
        if (!cursor || !cursor.position.equals(ref.position)) continue
        await this.bot.placeBlock(ref, faceVec) // right click on the cursor face
        return true
      }
      return false
    } finally { this.focusDepth-- }
  }

  entityVisiblePoint (e) {
    if (!e?.position) return null
    for (const f of [0.85, 0.5, 0.3, 0.65, 0.15]) {
      const pt = e.position.offset(0, (e.height || 1.8) * f, 0)
      const eye = this.eyePos()
      const hit = this.firstBlockToward(pt)
      if (!hit) return pt
      const hitDist = eye.distanceTo(hit.intersect || hit.position.offset(0.5, 0.5, 0.5))
      if (hitDist >= eye.distanceTo(pt) - 0.35) return pt
    }
    return null
  }

  // Face the entity, confirm the cursor is on it, only then attack.
  async attackVisible (e, opts = {}) {
    if (!e?.position) return false
    // Players are never attacked except renren in explicit PvP mode.
    if (e.type === 'player' && !(opts.pvp && isPvPTarget(e))) return false
    if (this.bot.entity.position.distanceTo(e.position) > 3.6) return false
    this.focusDepth++
    try {
      for (const f of [0.85, 0.5, 0.65, 0.3]) {
        if (!this.entityVisiblePoint(e)) return false // occluded by a block
        await this.aimAt(e.position.offset(0, (e.height || 1.8) * f, 0))
        let at = null
        try { at = this.bot.entityAtCursor(4) } catch {}
        if (at && at.id === e.id) { this.bot.attack(e); return true } // left click on cursor entity
      }
      return false
    } finally { this.focusDepth-- }
  }

  yawDiffTo (point) {
    const eye = this.eyePos()
    const yaw = Math.atan2(-(point.x - eye.x), -(point.z - eye.z))
    let d = yaw - this.bot.entity.yaw
    while (d > Math.PI) d -= Math.PI * 2
    while (d < -Math.PI) d += Math.PI * 2
    return d
  }

  doJump (force = false) {
    const now = Date.now()
    if (!force && now - this.lastJumpAt < 450) return 'jump cooling down'
    this.lastJumpAt = now
    this.holdKey('space', true)
    setTimeout(() => this.holdKey('space', false), 280)
    return 'jumped'
  }

  // Renren's climb: keep looking straight down, hold Space to jump,
  // and right-click while airborne so the held block lands under our
  // feet; land on it and repeat. This is only virtual mouse/keys --
  // no coordinate placement, no digging under renren, and no jump if
  // the headroom / landing cell is occupied or hazardous.
  async pillarUp (blocks = 1, { gen = this.actionGen, targetY = null } = {}) {
    if (this.pillarBusy) return 'pillar already in progress'
    if (!this.spawned || !this.bot?.entity) return 'pillar failed: not spawned'
    if (this.windowOpen) return 'pillar failed: window open'
    if (this.combat && !arguments[1]?.allowCombat) return 'pillar failed: in combat'
    const Vec3 = require('vec3')
    const want = Math.max(1, Math.min(12, Math.floor(blocks) || 1))
    const previousHeld = this.bot.heldItem?.name || null
    let climbed = 0
    this.pillarBusy = true
    this.navigationDepth++
    this.focusDepth++
    try {
      for (let step = 0; step < want; step++) {
        if (!this.spawned || gen !== this.actionGen) break
        if (targetY != null && this.bot.entity.position.y >= targetY - 0.25) break
        const item = choosePillarItem(this.bot.inventory.items())
        if (!item) return climbed
          ? `pillared up ${climbed} block(s), then ran out of placeable blocks`
          : 'pillar failed: no placeable block in inventory'
        // Wait to be grounded (not falling into a deeper hole).
        const groundDeadline = Date.now() + 2500
        while (this.spawned && gen === this.actionGen && !this.bot.entity.onGround &&
               Date.now() < groundDeadline) await sleep(50)
        if (!this.bot.entity.onGround) return `pillar failed after ${climbed}: not on ground`
        const start = this.bot.entity.position.clone()
        const cell = start.floored()
        const support = this.bot.blockAt(cell.offset(0, -1, 0))
        const feetBlock = this.bot.blockAt(cell)
        const headBlock = this.bot.blockAt(cell.offset(0, 1, 0))
        const aboveHead = this.bot.blockAt(cell.offset(0, 2, 0))
        const passable = b => b && (b.boundingBox === 'empty' ||
          ['air', 'cave_air', 'void_air', 'grass', 'short_grass', 'tall_grass', 'fern', 'snow'].includes(b.name))
        if (!support || support.boundingBox !== 'block' ||
            /lava|fire|magma|cactus|powder_snow/.test(support.name)) {
          return `pillar failed after ${climbed}: no safe block under feet`
        }
        if (!passable(feetBlock) || !passable(headBlock) || !passable(aboveHead)) {
          return `pillar failed after ${climbed}: no headroom to jump`
        }
        if ([feetBlock, headBlock, aboveHead].some(b => b && /water|lava/.test(b.name))) {
          return `pillar failed after ${climbed}: in water/lava`
        }
        // Nobody else in the column we are about to fill / jump into.
        const occupied = Object.values(this.bot.entities || {}).some(e => e && e !== this.bot.entity && e.position &&
          Math.floor(e.position.x) === cell.x && Math.floor(e.position.z) === cell.z &&
          e.position.y > start.y - 0.5 && e.position.y < start.y + 2.6)
        if (occupied) return `pillar failed after ${climbed}: someone is in the way above`

        // Nudge toward the centre of our own cell with W only, so the
        // placed block is squarely under us rather than at an edge.
        this.releaseAllKeys()
        const centre = cell.offset(0.5, 0, 0.5)
        if (Math.hypot(centre.x - start.x, centre.z - start.z) > 0.34) {
          await this.smoothLookAt({ x: centre.x, y: start.y + 1.6, z: centre.z }, true)
          const centreDeadline = Date.now() + 650
          while (this.spawned && gen === this.actionGen && Date.now() < centreDeadline) {
            const me = this.bot.entity.position
            if (Math.floor(me.x) !== cell.x || Math.floor(me.z) !== cell.z) break
            if (Math.hypot(centre.x - me.x, centre.z - me.z) <= 0.26) break
            this.holdKey('w', true)
            await sleep(60)
          }
          this.holdKey('w', false)
          await sleep(80)
          if (!this.bot.entity.onGround ||
              Math.floor(this.bot.entity.position.x) !== cell.x ||
              Math.floor(this.bot.entity.position.z) !== cell.z) {
            return `pillar failed after ${climbed}: could not centre in the cell`
          }
        }

        await this.selectItem(item, 'hand')
        await sleep(120)
        let placed = false
        // Timing varies with server/Geyser delay: retry with the
        // right-click a little higher in the jump each time.
        for (const threshold of [0.86, 1.0, 1.1]) {
          if (!this.spawned || gen !== this.actionGen) break
          const jumpStartY = this.bot.entity.position.y
          const yaw = this.bot.entity.yaw
          const eye = this.eyePos()
          // Almost exactly straight down, preserving yaw (a point
          // directly below would make yaw undefined and spin us).
          await this.smoothLookAt({
            x: eye.x - Math.sin(yaw) * 0.02,
            y: eye.y - 3,
            z: eye.z - Math.cos(yaw) * 0.02
          }, true)
          const cursor = this.cursorBlock(4.5)
          if (!cursor || !cursor.position.equals(support.position)) {
            return `pillar failed after ${climbed}: cursor is not on the block under my feet`
          }
          this.releaseAllKeys()
          this.holdKey('space', true) // Space: jump, looking down
          const jumpDeadline = Date.now() + 650
          while (this.spawned && gen === this.actionGen && Date.now() < jumpDeadline) {
            if (this.bot.entity.position.y >= jumpStartY + threshold) break
            await sleep(20)
          }
          try {
            const cursorNow = this.cursorBlock(4.5)
            if (cursorNow && cursorNow.position.equals(support.position) &&
                this.bot.entity.position.y > jumpStartY + 0.55) {
              // Right-click the top face under our feet, mid-jump.
              await this.bot.placeBlock(support, new Vec3(0, 1, 0))
              placed = true
            }
          } catch (e) {
            log('[java] pillar place attempt:', e.message)
          } finally {
            this.holdKey('space', false)
          }
          // Land on the new block (or back where we started).
          const landDeadline = Date.now() + 1400
          while (this.spawned && gen === this.actionGen && Date.now() < landDeadline) {
            if (this.bot.entity.onGround &&
                Math.abs(this.bot.entity.velocity?.y || 0) < 0.08) break
            await sleep(50)
          }
          await sleep(120)
          const nowY = this.bot.entity.position.y
          const placedBlock = this.bot.blockAt(cell)
          if (placedBlock && placedBlock.name === item.name && nowY >= start.y + 0.85) {
            placed = true
            break
          }
          placed = false
          if (nowY < start.y - 0.5) {
            return `pillar failed after ${climbed}: fell instead of climbing`
          }
          // Still in the same cell: try again a little higher.
          if (Math.floor(this.bot.entity.position.x) !== cell.x ||
              Math.floor(this.bot.entity.position.z) !== cell.z) break
        }
        if (!placed) return `pillar failed after ${climbed}: could not place ${item.name} under my feet`
        climbed++
        this.lastPillarAt = Date.now()
        log('[java] pillared up to', roundPos(this.bot.entity.position), 'with', item.name)
      }
      return `pillared up ${climbed} block(s) to y=${round1(this.bot.entity.position.y)}`
    } catch (e) {
      return `pillar failed after ${climbed}: ${e.message}`
    } finally {
      this.releaseAllKeys()
      this.pillarBusy = false
      this.navigationDepth = Math.max(0, this.navigationDepth - 1)
      this.focusDepth = Math.max(0, this.focusDepth - 1)
      // Put the tool we were holding back in hand.
      if (previousHeld && this.spawned && gen === this.actionGen &&
          this.bot.heldItem?.name !== previousHeld) {
        const back = this.bot.inventory.items().find(i => i.name === previousHeld)
        if (back) { try { await this.selectItem(back, 'hand') } catch {} }
      }
    }
  }

  doMove (dir, seconds) {
    this.clearControls()
    this.holdKey({ forward: 'w', back: 's', left: 'a', right: 'd' }[dir] || 'w', true)
    if (this.moveTimer) clearTimeout(this.moveTimer)
    this.moveTimer = setTimeout(() => this.holdKey({ forward: 'w', back: 's', left: 'a', right: 'd' }[dir] || 'w', false), seconds * 1000)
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
    if (!this.detour) { this.holdKey('a', false); this.holdKey('d', false); return false }
    if (Date.now() > this.detour.until) {
      this.holdKey('a', false); this.holdKey('d', false)
      this.detour = { ...this.detour, until: 0 }
      this.detour = null
      this.lastMovePos = null // re-measure from here
      return false
    }
    this.holdKey('a', this.detour.side === 'left')
    this.holdKey('d', this.detour.side === 'right')
    if (this.bot.entity.onGround) this.doJump()
    return true
  }

  startFollow () {
    this.wantFollow = true
    // Nested preparation steps (chop/mine/craft) must not restart
    // follow in the middle of a composite instruction.
    if (this.suppressFollowDepth > 0) return 'follow deferred until task done'
    this.follow = true
    if (this.followTimer) clearInterval(this.followTimer)
    let tick = 0
    this.followTimer = setInterval(async () => {
      if (!this.spawned || !this.follow) return
      // While fighting or aiming/acting, never look at (or walk toward)
      // the user: the target owns the view until the action is done.
      if (this.combat || this.focusDepth > 0 || this.navigationDepth > 0) return
      if (this.windowOpen) {
        // A window (crafting table etc.) is open: do not come closer.
        this.holdKey('w', false); this.holdKey('ctrl', false); this.holdKey('space', false)
        return
      }
      tick++
      const t = this.nearestEntity(null, { playersOnly: true })
      if (!t) {
        this.followMoving = false
        this.holdKey('w', false); this.holdKey('ctrl', false); this.holdKey('space', false)
        return
      }
      const d = t.distance
      // Hysteresis deadband: once close, stay still until renren is
      // clearly farther away. This stops fine back-and-forth pacing.
      if (this.followMoving && d < 2.4) this.followMoving = false
      if (!this.followMoving && d > 3.2) this.followMoving = true
      // Look only while actually following movement, about every 2s;
      // smoothLookAt also has an angle deadband.
      if (this.followMoving && tick % 10 === 0) {
        try { await this.lookAtEntity(t.entity) } catch {}
      }
      // Do not walk over dropped items while merely following.
      const itemNear = Object.values(this.bot.entities || {}).some(e => e && e.name === 'item' && e.position &&
        this.bot.entity.position.distanceTo(e.position) < 1.5)
      if (itemNear && d <= 3.4) {
        this.followMoving = false
        this.holdKey('w', false); this.holdKey('ctrl', false); this.holdKey('space', false)
        return
      }
      if (!this.followMoving) {
        this.holdKey('w', false); this.holdKey('ctrl', false); this.holdKey('space', false)
        this.holdKey('a', false); this.holdKey('d', false)
        return
      }
      this.checkStuck(true)
      this.applyDetour()
      const verticalToUser = t.entity.position.y - this.bot.entity.position.y
      const flatToUser = Math.hypot(t.entity.position.x - this.bot.entity.position.x,
        t.entity.position.z - this.bot.entity.position.z)
      if (!this.pillarBusy && this.bot.entity.onGround &&
          shouldPillar({
            vertical: verticalToUser, flat: flatToUser,
            stalled: (this.detour?.tries || 0) >= 2,
            hasBlock: Boolean(choosePillarItem(this.bot.inventory.items()))
          })) {
        // In a hole / below a ledge while following: look straight
        // down, jump with Space, right-click a block under our feet.
        await this.pillarUp(1, { gen: this.actionGen })
        return
      }
      const cliff = this.bot.entity.onGround && this.cliffAhead()
      if (cliff && !this.detour) {
        this.detour = { side: Math.random() < 0.5 ? 'left' : 'right', until: Date.now() + 900, tries: 1 }
      }
      this.holdKey('w', !cliff)
      const dash = d > 7
      this.holdKey('ctrl', dash)
      if (this.bot.entity.onGround) {
        const front = this.bot.blockAtCursor(1.2)
        if (front) this.doJump()
      }
    }, 200)
    return 'follow started'
  }

  stopFollow () {
    this.followMoving = false
    this.follow = false
    this.wantFollow = false
    if (this.followTimer) { clearInterval(this.followTimer); this.followTimer = null }
    this.holdKey('w', false)
    this.holdKey('ctrl', false)
    this.holdKey('space', false)
    return 'follow stopped'
  }

  async doAttack (filter) {
    // Absolute rule: players are never attacked, even if named.
    if (filter && (filter.toLowerCase() === 'player' ||
        Object.values(this.bot.entities || {}).some(e => e && e.type === 'player' &&
          (e.username || '').toLowerCase() === filter.toLowerCase()))) {
      return 'players are never attacked'
    }
    const t = this.nearestEntity(filter, { hostileOnly: true, maxDistance: 18 })
    if (!t) return filter ? `no hostile mob matching ${filter}` : 'no hostile mob nearby'
    if (t.distance > 3.6) {
      const r = this.startCombat(filter, 0, { targetId: t.entity.id, manual: true })
      return `${t.entity.name} is ${round1(t.distance)}m away; chasing it (${r})`
    }
    const hit = await this.attackVisible(t.entity)
    if (!hit) return `could not get cursor on ${t.entity.name} (occluded?), not attacking`
    return `attacked ${t.entity.name} at ${round1(t.distance)}m`
  }

  equipBestWeapon () {
    const rank = n => {
      const tier = n.startsWith('netherite') ? 50 : n.startsWith('diamond') ? 40
        : n.startsWith('iron') ? 30 : n.startsWith('stone') ? 20 : n.startsWith('golden') ? 12 : 10
      const kind = n.endsWith('_sword') ? 5 : n.endsWith('_axe') ? 4
        : n.endsWith('_pickaxe') ? 2 : n.endsWith('_shovel') ? 1 : 0
      return tier + kind
    }
    const weapon = this.bot.inventory.items()
      .filter(i => /(_sword|_axe|_pickaxe|_shovel)$/.test(i.name))
      .sort((a, b) => rank(b.name) - rank(a.name))[0]
    if (weapon && this.bot.heldItem?.name !== weapon.name) {
      return this.selectItem(weapon, 'hand').then(() => weapon.name).catch(() => null)
    }
    return Promise.resolve(weapon?.name || null)
  }

  // Combat / standing defence. Manual combat and auto-defence share
  // this loop: face the mob (never renren), chase it with WASD/Ctrl/
  // Space even if it backs off beyond 5 blocks, and left-click only
  // when the cursor is on it. The chase is bounded around renren /
  // the starting anchor and by time, so distant unrelated mobs are
  // not hunted. Players are never targeted.
  startPvP () {
    const target = Object.values(this.bot.entities || {}).find(e => e?.position && isPvPTarget(e))
    if (!target) return 'pvp target renren not found'
    this.stopFollow()
    this.defenseSuppressedUntil = Date.now() + 10 * 60 * 1000
    return this.startCombat(null, 0, { pvp: true, targetId: target.id, manual: true })
  }

  startCombat (filter, lowHealth, opts = {}) {
    if (filter && filter.toLowerCase() === 'player' && !opts.pvp) return 'combat never targets players outside explicit pvp'
    let first = null
    if (opts.targetId != null) {
      const e = Object.values(this.bot.entities || {})
        .find(x => x && x.id === opts.targetId && x.position && (opts.pvp ? isPvPTarget(x) : isHostile(x)))
      if (e) first = { entity: e, distance: this.bot.entity.position.distanceTo(e.position) }
    }
    if (!first && !opts.pvp) first = this.nearestEntity(filter, { hostileOnly: true, maxDistance: 18 })
    if (!first) return opts.pvp ? 'pvp target renren not found' : `no hostile mob within 18m${filter ? ' matching ' + filter : ''}`
    const wasDefense = Boolean(this.combat?.auto)
    this.stopCombat('restart', { keepDefense: true })
    const user = this.nearestEntity(null, { playersOnly: true })
    const anchor = opts.anchor || (user ? user.entity.position.clone() : this.bot.entity.position.clone())
    this.combat = {
      filter: filter || null,
      lowHealth: lowHealth || 0,
      startedAt: Date.now(),
      deadline: Date.now() + (opts.pvp ? 10 * 60 * 1000 : opts.auto ? 60000 : 90000),
      attacks: 0,
      targetId: first.entity.id,
      targetName: first.entity.username || first.entity.name,
      auto: Boolean(opts.auto),
      pvp: Boolean(opts.pvp),
      manual: Boolean(opts.manual),
      anchor,
      lastSeenAt: Date.now(),
      lastAttackAt: 0,
      strafeSide: Math.random() < 0.5 ? 'a' : 'd',
      strafeUntil: 0
    }
    if (opts.auto) this.defenseBusy = true
    else if (wasDefense) this.defenseBusy = false
    this.equipBestWeapon().catch(() => {})
    let tick = 0
    this.combatTimer = setInterval(async () => {
      if (!this.spawned || !this.combat || this.combatBusy) return
      this.combatBusy = true
      try {
        tick++
        const combat = this.combat
        if (Date.now() > combat.deadline) {
          this.lastCombatResult = `defence timed out after ${combat.attacks} attacks`
          this.stopCombat('defence timeout')
          return
        }
        if (combat.lowHealth && this.bot.health != null && this.bot.health <= combat.lowHealth) {
          this.lastCombatResult = `retreated at health ${this.bot.health}`
          this.stopCombat('low health')
          this.doFlee(3)
          return
        }
        // Stick to the locked target while it lives; a spider that
        // jumps/climbs away is still chased. Only when it is gone do
        // we look for the next genuine threat.
        let target = Object.values(this.bot.entities || {})
          .find(e => e && e.id === combat.targetId && e.position && (combat.pvp ? isPvPTarget(e) : isHostile(e)))
        if (!target && combat.pvp) {
          target = Object.values(this.bot.entities || {}).find(e => e?.position && isPvPTarget(e)) || null
          if (target) combat.targetId = target.id
        }
        if (target) combat.lastSeenAt = Date.now()
        if (!target) {
          if (combat.pvp && Date.now() - combat.lastSeenAt < 15000) {
            this.clearControls()
            return
          }
          const next = combat.pvp ? null : combat.auto
            ? this.findDefenseThreat()
            : this.nearestEntity(combat.filter, { hostileOnly: true, maxDistance: 18 })
          const nextEntity = next?.entity || null
          if (!nextEntity) {
            this.lastCombatResult = `${combat.targetName || 'target'} gone after ${combat.attacks} attacks`
            this.stopCombat('target gone')
            return
          }
          target = nextEntity
          combat.targetId = target.id
          combat.targetName = target.username || target.name
          combat.lastSeenAt = Date.now()
        }
        const me = this.bot.entity.position
        const distance = me.distanceTo(target.position)
        const userNow = this.nearestEntity(null, { playersOnly: true })
        const anchorDist = Math.hypot(target.position.x - combat.anchor.x, target.position.z - combat.anchor.z)
        const userDist = userNow ? target.position.distanceTo(userNow.entity.position) : Infinity
        // Chase bound: far beyond the old 5m, but not across the map
        // or away from renren into unrelated territory.
        if ((!combat.pvp && (distance > 28 || (anchorDist > 34 && userDist > 24))) || distance > 96) {
          this.lastCombatResult = `stopped chase at ${round1(distance)}m after ${combat.attacks} attacks`
          this.stopCombat('target too far')
          return
        }
        if (tick % 5 === 0) await this.equipBestWeapon()
        const aimPoint = target.position.offset(0, (target.height || 1.8) * 0.85, 0)
        const yawDiff = Math.abs(this.yawDiffTo(aimPoint))
        try { await this.smoothLookAt(aimPoint, false, yawDiff > 0.8 ? 0.65 : 0.3) } catch {}
        if (!this.combat || this.combat !== combat) return
        const facing = Math.abs(this.yawDiffTo(aimPoint)) < 0.55
        const flat = Math.hypot(target.position.x - me.x, target.position.z - me.z)
        const rise = target.position.y - me.y
        // Target on a ledge / spider on a wall above us: pillar up
        // under our own feet (look down, Space, right-click) instead
        // of pushing into the wall forever.
        if (facing && rise > 2.1 && flat < 5 && this.bot.entity.onGround &&
            choosePillarItem(this.bot.inventory.items())) {
          this.clearControls()
          await this.pillarUp(1, { allowCombat: true })
          return
        }
        this.checkStuck(distance > 3 && facing)
        if (facing) this.applyDetour(); else { this.holdKey('a', false); this.holdKey('d', false) }
        const creeper = target.name === 'creeper'
        const retreat = creeper && distance < 3.1
        this.holdKey('w', !retreat && distance > (creeper ? 3.0 : 2.7) && facing)
        this.holdKey('s', facing && (retreat || distance < 1.5))
        this.holdKey('ctrl', facing && (retreat || distance > 4.5))
        // Strafe while closing on ranged mobs so arrows miss.
        if (RANGED_HOSTILE.has(target.name) && distance > 4 && facing) {
          if (Date.now() > combat.strafeUntil) {
            combat.strafeSide = combat.strafeSide === 'a' ? 'd' : 'a'
            combat.strafeUntil = Date.now() + 700
          }
          this.holdKey('a', combat.strafeSide === 'a')
          this.holdKey('d', combat.strafeSide === 'd')
        }
        if (!retreat && distance > 3 && facing && this.bot.entity.onGround && this.cursorBlock(1.2)) {
          this.doJump()
        }
        const attackGap = creeper ? 700 : combat.pvp ? 600 : 550
        if (!retreat && distance <= 3.4 && facing &&
            Date.now() - combat.lastAttackAt >= attackGap) {
          combat.lastAttackAt = Date.now()
          if (await this.attackVisible(target, { pvp: combat.pvp })) combat.attacks++
          if (creeper && this.combat === combat) {
            // Hit-and-run: back out of explosion range after a swing.
            this.holdKey('w', false); this.holdKey('s', true); this.holdKey('ctrl', true)
          }
        }
      } catch (e) {
        log('[java] combat tick error', e.message)
      } finally { this.combatBusy = false }
    }, 200)
    return `${opts.pvp ? 'pvp started' : opts.auto ? 'defending' : 'combat started'} vs ${first.entity.username || first.entity.name} at ${round1(first.distance)}m`
  }

  stopCombat (why, opts = {}) {
    if (this.combatTimer) { clearInterval(this.combatTimer); this.combatTimer = null }
    const was = this.combat
    if (was && why) log('[java] combat stopped:', why)
    this.combat = null
    this.combatBusy = false
    if (was?.auto && !opts.keepDefense) this.defenseBusy = false
    if (!was || opts.keepDefense) return 'combat stopped'
    this.clearControls()
    const cancelled = String(why || '').startsWith('cancel')
    if (this.spawned && !['stop', 'flee', 'died', 'restart'].includes(why) && !cancelled) {
      // Threat handled: return to renren, then resume follow. If a
      // chat instruction was paused for defence, the queue runner
      // resumes it after this (it waits while defence is busy).
      const gen = this.actionGen
      if (was.auto) { this.defenseBusy = true; this.defenseReturning = true }
      ;(async () => {
        try {
          const user = this.nearestEntity(null, { playersOnly: true })
          if (user && gen === this.actionGen && !this.combat) {
            const p = user.entity.position
            const d = this.bot.entity.position.distanceTo(p)
            if (d > 3.2) await this.doGoto(p.x, p.y, p.z, 2.2, { gen, timeoutMs: 30000 })
          }
        } catch {}
        if (was.auto) { this.defenseBusy = false; this.defenseReturning = false }
        if (this.spawned && gen === this.actionGen && !this.combat && !this.pendingInstruction) {
          this.startFollow()
        }
        if (this.pendingInstruction) {
          this.runInstructionQueue().catch(e => log('[java] instruction queue error', e.message))
        }
      })()
    }
    return 'combat stopped'
  }

  // Build defence candidates from loaded hostile entities, using
  // position history to tell "closing on renren/bot" from a mob that
  // merely exists somewhere in loaded chunks.
  findDefenseThreat () {
    if (!this.spawned || !this.bot?.entity) return null
    const me = this.bot.entity.position
    const user = this.nearestEntity(null, { playersOnly: true })
    const userPos = user?.entity?.position || null
    const now = Date.now()
    const recentDamage = now - (this.lastDamageAt || 0) < 6000
    const arrowNear = Object.values(this.bot.entities || {}).some(e => {
      if (!e?.position || !/arrow/.test(e.name || '')) return false
      return me.distanceTo(e.position) < 7 ||
        (userPos && userPos.distanceTo(e.position) < 7)
    })
    const candidates = []
    for (const e of Object.values(this.bot.entities || {})) {
      if (!isHostile(e) || !e.position) continue
      const dBot = me.distanceTo(e.position)
      const dUser = userPos ? userPos.distanceTo(e.position) : Infinity
      const hist = this.entityHistory.get(e.id)
      let closingToBot = 0; let closingToUser = 0
      if (hist && now > hist.at) {
        const dt = (now - hist.at) / 1000
        if (dt >= 0.15 && dt <= 3) {
          closingToBot = (hist.dBot - dBot) / dt
          if (Number.isFinite(hist.dUser) && Number.isFinite(dUser)) {
            closingToUser = (hist.dUser - dUser) / dt
          }
        }
      }
      candidates.push({
        entity: e, id: e.id, name: e.name, type: e.type,
        distanceToBot: dBot, distanceToUser: dUser,
        closingToBot, closingToUser, recentDamage, arrowNear
      })
    }
    return selectDefenseThreat(candidates)
  }

  updateEntityHistory () {
    if (!this.bot?.entity) return
    const me = this.bot.entity.position
    const user = this.nearestEntity(null, { playersOnly: true })
    const userPos = user?.entity?.position || null
    const now = Date.now()
    const seen = new Set()
    for (const e of Object.values(this.bot.entities || {})) {
      if (!e?.position || e.type === 'player') continue
      seen.add(e.id)
      const prev = this.entityHistory.get(e.id)
      // Keep a ~0.6s-old sample so closing speed is meaningful.
      if (!prev || now - prev.at >= 600) {
        this.entityHistory.set(e.id, {
          x: e.position.x, y: e.position.y, z: e.position.z, at: now,
          dBot: me.distanceTo(e.position),
          dUser: userPos ? userPos.distanceTo(e.position) : Infinity
        })
      }
    }
    for (const id of this.entityHistory.keys()) {
      if (!seen.has(id)) this.entityHistory.delete(id)
    }
  }

  // Standing rule entry point, called from the safety loop. Defence
  // pre-empts follow/work; a paused chat instruction is re-queued
  // and resumes afterwards. Never targets players.
  maybeAutoDefend () {
    if (!this.defenseEnabled || !this.spawned || !this.bot?.entity) return false
    if (this.combat || this.combat?.pvp || (this.defenseBusy && !this.defenseReturning) || this.pillarBusy) return false
    if (Date.now() < (this.defenseSuppressedUntil || 0)) return false
    if (this.bot.health != null && this.bot.health <= 0) return false
    if (this.inWater || this.windowOpen) return false
    const threat = this.findDefenseThreat()
    if (!threat) return false
    log('[java] auto-defence:', threat.name,
      'dBot', round1(threat.distanceToBot), 'dUser', round1(threat.distanceToUser))
    this.defenseBusy = true
    if (this.activeInstruction && !this.pendingInstruction) {
      // Pause, do not lose, the current chat instruction.
      this.pendingInstruction = this.activeInstruction
    }
    this.defenseReturning = false
    this.cancelCurrent('auto-defence vs ' + threat.name)
    this.defenseBusy = true // cancelCurrent cleared it via stopCombat
    const r = this.startCombat(null, 0, { targetId: threat.id, auto: true })
    log('[java] auto-defence start:', r)
    if (!this.combat) { this.defenseBusy = false; return false }
    this.botChat(`${threat.name}が襲ってきてるから守るね！`, true)
    return true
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
    this.holdKey('ctrl', true)
    this.holdKey('w', true)
    setTimeout(() => { this.holdKey('w', false); this.holdKey('ctrl', false) }, seconds * 1000)
    return `fleeing for ${seconds}s`
  }

  dragonStatus () {
    const dragon = this.entityList('dragon')
    const crystals = this.entityList('crystal')
    return { dragon, crystals: crystals.length, health: this.bot?.health ?? null }
  }

  async equipBestTool (kind) {
    const re = kind === 'axe' ? /_axe$/ : kind === 'shovel' ? /_shovel$/ : /_pickaxe$/
    const tools = this.bot.inventory.items().filter(i => re.test(i.name))
    if (!tools.length) return
    const rank = n => n.startsWith('netherite') ? 5 : n.startsWith('diamond') ? 4 : n.startsWith('iron') ? 3 : n.startsWith('stone') ? 2 : 1
    tools.sort((a, b) => rank(b.name) - rank(a.name))
    if (this.bot.heldItem?.name !== tools[0].name) { try { await this.selectItem(tools[0], 'hand') } catch {} }
  }

  async doDig () {
    // Only the block the cursor is actually on -- never one behind it.
    const block = this.cursorBlock(4.5)
    if (!block) return 'no block in reach'
    const name = block.name
    try {
      await this.equipBestTool(/log|planks|wood/.test(name) ? 'axe' : /dirt|sand|gravel/.test(name) ? 'shovel' : 'pickaxe')
      if (!(await this.digVisible(block))) return `cursor not on ${name} (occluded?), not digging`
      return `dug ${name}`
    } catch (e) {
      return `dig failed: ${e.message}`
    }
  }

  async doPlace () {
    const held = this.bot.heldItem
    if (!held) return 'nothing in hand (equip a block first)'
    const ref = this.cursorBlock(4.5)
    if (!ref) return 'no block in reach to place against'
    try {
      const Vec3 = require('vec3')
      if (!(await this.placeVisible(ref, new Vec3(0, 1, 0)))) return 'cursor not on that block face, not placing'
      return `placed ${held.name}`
    } catch (e) {
      return `place failed: ${e.message}`
    }
  }

  // "Chop N logs": repeatedly find the nearest log, walk to it, dig it,
  // until N logs are dug, then come back near the user.
  // Walk over nearby dropped items to pick them up.
  async pickupNearby (maxDist = 16, { includeRecent = false } = {}) {
    let picked = 0
    const attempted = new Set()
    for (let i = 0; i < 12 && this.spawned; i++) {
      const items = Object.values(this.bot.entities || {})
        .filter(e => e && e.name === 'item' && e.position && !attempted.has(e.id) &&
          this.bot.entity.position.distanceTo(e.position) <= maxDist &&
          (includeRecent || !(this.recentDrops || []).some(q => Date.now() - q.at < 120000 &&
            Math.hypot(q.x - e.position.x, q.z - e.position.z) < 2)))
        .sort((a, b) => this.bot.entity.position.distanceTo(a.position) - this.bot.entity.position.distanceTo(b.position))
      if (!items.length) break
      const item = items[0]
      attempted.add(item.id)
      const before = this.bot.inventory.items().reduce((a, x) => a + x.count, 0)
      await this.doGoto(item.position.x, item.position.y, item.position.z, 0.45)
      // Walk through the exact drop position; standing merely near it
      // can leave the stack just outside pickup range.
      if (this.bot.entities?.[item.id]) {
        await this.doGoto(item.position.x, item.position.y, item.position.z, 0.2)
      }
      await sleep(600)
      const after = this.bot.inventory.items().reduce((a, x) => a + x.count, 0)
      if (after > before) picked += after - before
      // If this stack is unreachable/despawned, try the next one rather
      // than giving up on every dropped item.
    }
    return picked
  }

  async doChop (count = 3) {
    const gen = this.actionGen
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
      const triedLogs = new Set()
      while (dug < want && this.spawned && gen === this.actionGen) {
        const positions = (bot.findBlocks({ matching: ids, maxDistance: 32, count: 24 }) || [])
          .filter(q => !triedLogs.has(`${q.x},${q.y},${q.z}`))
          .sort((a, b) => bot.entity.position.distanceTo(a) - bot.entity.position.distanceTo(b))
        if (!positions.length) break
        const foundPos = positions[0]
        triedLogs.add(`${foundPos.x},${foundPos.y},${foundPos.z}`)
        if (bot.entity.position.distanceTo(foundPos.offset(0.5, 0.5, 0.5)) > 3.5) {
          await this.doGoto(foundPos.x, foundPos.y, foundPos.z, 2.4)
        }
        let block = bot.blockAt(foundPos)
        if (!block || !/(_log|_stem)$/.test(block.name)) continue
        if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4.5) continue
        // If a block in front occludes this log, step around to a side
        // with a clear view instead of digging through the front block.
        if (!this.visibleBlockPoint(block)) {
          let cleared = false
          for (const [ox, oz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
            await this.doGoto(foundPos.x + ox + 0.5, foundPos.y, foundPos.z + oz + 0.5, 0.9)
            block = bot.blockAt(foundPos)
            if (block && this.visibleBlockPoint(block)) { cleared = true; break }
          }
          if (!cleared) continue // occluded log: pick another, never dig through
        }
        if (!(await this.digVisible(block))) continue
        dug++
        await sleep(400)
        await this.pickupNearby(8) // collect the dropped log
      }
      const t = this.nearestEntity(null, { playersOnly: true })
      let back = false
      if (t && !this._ironTask) {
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

  // "Mine N stone": dig stone/cobblestone near the bot's feet (足元),
  // pick up the cobblestone, then come back near the user and follow.
  // Safety: never dig straight down under ourselves into a fall (step
  // aside first if the stone is the block we stand on, and skip stone
  // with air/lava/water underneath), and never dig under the user.
  async doMine (count = 3) {
    const gen = this.actionGen
    const bot = this.bot
    const want = Math.max(1, Math.min(64, Math.floor(count) || 3))
    const wasFollowing = this.follow
    if (wasFollowing) this.stopFollow()
    const cobbleCount = () => bot.inventory.items()
      .filter(i => i.name === 'cobblestone' || i.name === 'cobbled_deepslate')
      .reduce((a, i) => a + i.count, 0)
    const before = cobbleCount()
    let dug = 0
    const tried = new Set()
    try {
      // Hold a pickaxe if we have one (wooden pickaxe is enough for stone).
      const pick = bot.inventory.items().find(i => /pickaxe$/.test(i.name))
      if (pick && bot.heldItem?.name !== pick.name) {
        try { await this.selectItem(pick, 'hand') } catch {}
      }
      const ids = []
      for (const name of ['stone', 'cobblestone', 'deepslate']) {
        const b = bot.registry?.blocksByName?.[name]
        if (b) ids.push(b.id)
      }
      if (!ids.length) return 'stone block types unknown'
      const badBelow = new Set(['air', 'cave_air', 'void_air', 'lava', 'water'])
      let attempts = 0
      while (cobbleCount() - before < want && dug < want * 4 && attempts < 12 && this.spawned && gen === this.actionGen) {
        attempts++
        const me = bot.entity.position
        const user = this.nearestEntity(null, { playersOnly: true })
        const positions = bot.findBlocks({ matching: ids, maxDistance: 48, count: 80 }) || []
        const candidates = positions
          .map(p => ({ p, block: bot.blockAt(p) }))
          .filter(({ p, block }) => {
            if (!block || !/^(stone|cobblestone|deepslate)$/.test(block.name)) return false
            if (tried.has(`${p.x},${p.y},${p.z}`)) return false
            // Prefer foot level, but allow exposed stone on a bank/cliff.
            if (p.y > me.y + 6 || p.y < me.y - 12) return false
            // Only exposed stone (a face we can actually see/reach),
            // not stone buried under dirt.
            const exposed = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]]
              .some(d => {
                const n = bot.blockAt(p.offset(d[0], d[1], d[2]))
                return n && (n.name === 'air' || n.name === 'cave_air' || n.name === 'water')
              })
            if (!exposed) return false
            // Never dig the block the user is standing on.
            if (user) {
              const up = user.entity.position
              if (Math.floor(up.x) === p.x && Math.floor(up.z) === p.z &&
                  p.y >= Math.floor(up.y) - 1 && p.y <= Math.floor(up.y)) return false
            }
            // Skip stone with nothing solid underneath (fall / lost drop).
            const below = bot.blockAt(p.offset(0, -1, 0))
            if (!below || badBelow.has(below.name)) return false
            // Skip stone next to lava.
            for (const d of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
              const n = bot.blockAt(p.offset(d[0], d[1], d[2]))
              if (n && n.name === 'lava') return false
            }
            return true
          })
          .sort((a, b) => {
            // Closest to our feet first; stone at/below foot level preferred.
            const score = ({ p }) => {
              const horiz = Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z)
              const vert = Math.abs(p.y - (me.y - 1))
              return horiz + vert * 1.5
            }
            return score(a) - score(b)
          })
        if (!candidates.length) {
          const got = await this.digDownForStone(want - (cobbleCount() - before))
          dug += got
          break
        }
        const { p } = candidates[0]
        tried.add(`${p.x},${p.y},${p.z}`)
        // If it is the block under our own feet, step aside first so we
        // do not dig straight down and fall in.
        const standingOnIt = Math.floor(me.x) === p.x && Math.floor(me.z) === p.z &&
          p.y === Math.floor(me.y) - 1
        if (standingOnIt) {
          await this.doGoto(p.x + 2.5, me.y, p.z + 0.5, 0.8)
        } else if (me.distanceTo(p.offset(0.5, 0.5, 0.5)) > 3.5) {
          await this.doGoto(p.x + 0.5, p.y, p.z + 0.5, 2.2)
        }
        const block = bot.blockAt(p)
        if (!block || !/^(stone|cobblestone|deepslate)$/.test(block.name)) continue
        if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4.5) continue
        // Still standing on it after moving? Do not dig straight down.
        const now = bot.entity.position
        if (Math.floor(now.x) === p.x && Math.floor(now.z) === p.z &&
            p.y === Math.floor(now.y) - 1) continue
        // Occluded stone (block in front): skip it, dig another --
        // never reach through the front block.
        if (!(await this.digVisible(block))) continue
        dug++
        await sleep(400)
        await this.pickupNearby(8) // collect the dropped cobblestone
      }
      const gained = cobbleCount() - before
      const t = this.nearestEntity(null, { playersOnly: true })
      let back = false
      if (t && !this._ironTask) {
        const r = await this.doGoto(t.entity.position.x, t.entity.position.y, t.entity.position.z, 2.2)
        back = String(r).startsWith('arrived')
      }
      if (!dug) return 'no stone found near my feet or could not reach it safely'
      return `mined ${dug} stone block(s), got ${gained}/${want} cobblestone${back ? ' and came back' : ' (could not fully return)'}`
    } catch (e) {
      return `mine failed after ${dug} stone block(s), got ${cobbleCount() - before} cobblestone: ${e.message}`
    } finally {
      if (this.spawned && !this._ironTask) this.startFollow()
    }
  }

  // --- Generic gathering (AI-player errands) ---------------------------
  // One adaptive task engine for "go get me X": look at inventory,
  // health, surroundings and the way back, then decide preparation,
  // exploration, mining, retreat and return on the spot. Iron is the
  // first resource; coal/copper/gold/etc., wood, stone and food reuse
  // the same engine instead of being separate rigid scripts.
  pickaxeRank (name) {
    if (!name || !/_pickaxe$/.test(name)) return 0
    if (name.startsWith('netherite')) return 5
    if (name.startsWith('diamond')) return 4
    if (name.startsWith('iron')) return 3
    if (name.startsWith('stone')) return 2
    return 1 // wooden / golden
  }

  bestPickaxe () {
    const picks = this.bot.inventory.items().filter(i => /_pickaxe$/.test(i.name))
    picks.sort((a, b) => this.pickaxeRank(b.name) - this.pickaxeRank(a.name))
    return picks[0] || null
  }

  async equipPickaxeAtLeast (minRank) {
    const pick = this.bestPickaxe()
    if (!pick || this.pickaxeRank(pick.name) < minRank) return null
    if (this.bot.heldItem?.name !== pick.name) {
      try { await this.selectItem(pick, 'hand') } catch { return null }
    }
    return pick
  }

  // Prepare a pickaxe of at least minRank from whatever we have / can
  // get nearby: logs -> planks -> table -> wooden pickaxe -> stone ->
  // stone pickaxe (-> iron pickaxe only if ingots are already held;
  // smelting is not implemented yet, so say so honestly).
  async ensurePickaxe (minRank, gen) {
    const have = () => {
      const p = this.bestPickaxe()
      return p && this.pickaxeRank(p.name) >= minRank ? p : null
    }
    if (have()) return { ok: true, pickaxe: have().name }
    const alive = () => this.spawned && gen === this.actionGen
    try {
      if (minRank >= 3 && this.countItem(/^iron_ingot$/) < 3) {
        return { ok: false, reason: '鉄以上のツルハシがなくて、鉄インゴットも足りないよ（精錬はまだできないんだ）' }
      }
      // A crafting table must exist (nearby or in inventory) for tools.
      const tableId = this.bot.registry?.blocksByName?.crafting_table?.id
      const tableNear = tableId != null && this.bot.findBlock({ matching: tableId, maxDistance: 24 })
      if (!tableNear && this.countItem(/^crafting_table$/) < 1) {
        const r = await this.doCraft('crafting_table')
        log('[java] gather prep table:', r)
        if (!alive()) return { ok: false, reason: 'interrupted' }
      }
      if (!this.bestPickaxe()) {
        const r = await this.doCraft('wooden_pickaxe')
        log('[java] gather prep wooden pickaxe:', r)
        if (!alive()) return { ok: false, reason: 'interrupted' }
        if (!this.bestPickaxe()) return { ok: false, reason: '木のツルハシを作れなかったよ（木が近くにないかも）' }
      }
      if (minRank >= 2 && this.pickaxeRank(this.bestPickaxe().name) < 2) {
        if (this.countItem(/^(cobblestone|cobbled_deepslate)$/) < 3) {
          await this.equipPickaxeAtLeast(1)
          const r = await this.doMine(3)
          log('[java] gather prep stone:', r)
          if (!alive()) return { ok: false, reason: 'interrupted' }
        }
        if (this.countItem(/^(cobblestone|cobbled_deepslate)$/) < 3) {
          return { ok: false, reason: '石を3個集められなかったから石のツルハシを作れないよ' }
        }
        if (this.countItem(/^stick$/) < 2) {
          const r = await this.doCraft('stick')
          log('[java] gather prep sticks:', r)
        }
        const r = await this.doCraft('stone_pickaxe')
        log('[java] gather prep stone pickaxe:', r)
        if (!alive()) return { ok: false, reason: 'interrupted' }
      }
      if (minRank >= 3 && this.pickaxeRank(this.bestPickaxe()?.name) < 3) {
        if (this.countItem(/^stick$/) < 2) await this.doCraft('stick')
        const r = await this.doCraft('iron_pickaxe')
        log('[java] gather prep iron pickaxe:', r)
        if (!alive()) return { ok: false, reason: 'interrupted' }
      }
    } catch (e) {
      return { ok: false, reason: `準備に失敗したよ: ${e.message}` }
    }
    return have()
      ? { ok: true, pickaxe: have().name }
      : { ok: false, reason: '必要なツルハシを準備できなかったよ' }
  }

  // Self-defence while gathering: hand over to the standing
  // defence loop (face/chase/left-click, players never targeted)
  // and wait for it, instead of a separate 5m-only fighter.
  async defendSelf (gen, maxMs = 30000) {
    const threat = this.findDefenseThreat() ||
      this.nearestEntity(null, { hostileOnly: true, maxDistance: 7 })
    if (!threat && !this.combat) return false
    if (!this.combat) this.maybeAutoDefend()
    if (!this.combat && threat?.entity) {
      this.startCombat(null, 0, { targetId: threat.entity.id, auto: true })
      this.defenseBusy = true
    }
    const deadline = Date.now() + maxMs
    let fought = Boolean(this.combat)
    while (this.combat && Date.now() < deadline && this.spawned) {
      fought = true
      await sleep(400)
    }
    return fought
  }

  lightHere () {
    try {
      const b = this.bot.blockAt(this.bot.entity.position)
      const l = b && (b.light != null ? b.light : b.skyLight)
      return l != null ? l : 15
    } catch { return 15 }
  }

  async maybePlaceTorch (state) {
    if (Date.now() - (state.lastTorchAt || 0) < 20000) return
    if (this.lightHere() > 7) return
    if (this.countItem(/^torch$/) < 1) return
    state.lastTorchAt = Date.now()
    const r = await this.doPlaceItem('torch')
    log('[java] gather torch:', r)
  }

  // Exposed ore candidates in loaded chunks: a face open to air, not
  // next to lava, not the block under the user, not straight-down bait.
  findExposedOre (cfg, tried) {
    const bot = this.bot
    const ids = cfg.blocks.map(n => bot.registry?.blocksByName?.[n]?.id).filter(id => id != null)
    if (!ids.length) return []
    const me = bot.entity.position
    const user = this.nearestEntity(null, { playersOnly: true })
    const positions = bot.findBlocks({ matching: ids, maxDistance: 48, count: 64 }) || []
    return positions
      .map(p => ({ p, block: bot.blockAt(p) }))
      .filter(({ p, block }) => {
        if (!block || !cfg.blocks.includes(block.name)) return false
        if (tried.has(`${p.x},${p.y},${p.z}`)) return false
        if (p.y > me.y + 10 || p.y < me.y - 24) return false
        const exposed = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]]
          .some(d => {
            const n = bot.blockAt(p.offset(d[0], d[1], d[2]))
            return n && (n.name === 'air' || n.name === 'cave_air')
          })
        if (!exposed) return false
        for (const d of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
          const n = bot.blockAt(p.offset(d[0], d[1], d[2]))
          if (n && n.name === 'lava') return false
        }
        if (user) {
          const up = user.entity.position
          if (Math.floor(up.x) === p.x && Math.floor(up.z) === p.z &&
              p.y >= Math.floor(up.y) - 1 && p.y <= Math.floor(up.y)) return false
        }
        return true
      })
      .sort((a, b) => {
        const score = ({ p }) => Math.hypot(p.x + 0.5 - me.x, p.z + 0.5 - me.z) +
          Math.abs(p.y - me.y) * 1.2
        return score(a) - score(b)
      })
  }

  // One exploration step when no ore is visible: prefer cave air /
  // exposed stone faces (cliffs, cave mouths), else a fresh heading.
  // Bounded by anchor radius; visited spots are not retried.
  async exploreStep (state, gen) {
    const bot = this.bot
    const me = bot.entity.position
    const within = (p) => Math.hypot(p.x - state.anchor.x, p.z - state.anchor.z) <= state.maxRadius
    const fresh = (p) => ![...state.visited].some(v => Math.hypot(p.x - v.x, p.z - v.z) < 10)
    const targets = []
    const caveId = bot.registry?.blocksByName?.cave_air?.id
    if (caveId != null) {
      for (const p of bot.findBlocks({ matching: caveId, maxDistance: 48, count: 48 }) || []) {
        const d = me.distanceTo(p)
        if (d >= 7 && d <= 48 && p.y <= me.y + 3 && within(p) && fresh(p)) {
          targets.push({ p, score: d + Math.max(0, me.y - p.y) * 0.5 })
        }
      }
    }
    if (!targets.length) {
      const stoneIds = ['stone', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff']
        .map(n => bot.registry?.blocksByName?.[n]?.id).filter(id => id != null)
      for (const p of bot.findBlocks({ matching: stoneIds, maxDistance: 48, count: 64 }) || []) {
        const d = me.distanceTo(p)
        if (d < 12 || d > 48 || !within(p) || !fresh(p)) continue
        const exposed = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
          .some(dd => {
            const n = bot.blockAt(p.offset(dd[0], dd[1], dd[2]))
            return n && (n.name === 'air' || n.name === 'cave_air')
          })
        if (exposed) targets.push({ p, score: d + Math.abs(p.y - me.y) })
      }
    }
    targets.sort((a, b) => a.score - b.score)
    let goal = targets[0]?.p
    if (!goal) {
      // No cave/stone face in loaded chunks: walk a new heading so new
      // chunks load, rotating each time and staying near the anchor.
      for (let i = 0; i < 8 && !goal; i++) {
        const ang = state.heading + i * (Math.PI / 4)
        const cand = me.offset(Math.sin(ang) * 22, 0, Math.cos(ang) * 22)
        if (within(cand) && fresh(cand)) goal = cand
      }
      state.heading += Math.PI / 3
      if (!goal) goal = state.anchor // too far out: head back toward base
    }
    state.visited.push({ x: goal.x, z: goal.z })
    const before = me.clone()
    log('[java] gather explore ->', Math.round(goal.x), Math.round(goal.y), Math.round(goal.z))
    await this.doGoto(goal.x + 0.5, goal.y, goal.z + 0.5, 2.6)
    if (gen !== this.actionGen) return false
    const moved = Math.hypot(bot.entity.position.x - before.x, bot.entity.position.z - before.z)
    if (moved < 3) state.stuckSteps = (state.stuckSteps || 0) + 1
    else state.stuckSteps = 0
    return moved >= 3
  }

  // Return to renren, hand over what was gathered (drop it by his
  // feet and step back), and resume following. If he is not around,
  // keep the items and just report the count.
  async returnAndDeliver (dropRe, gained, gen) {
    const user = this.nearestEntity(null, { playersOnly: true })
    if (!user) return 'kept'
    const r = await this.doGoto(user.entity.position.x, user.entity.position.y, user.entity.position.z, 2.2)
    if (gen !== this.actionGen) return 'interrupted'
    if (!String(r).startsWith('arrived')) return 'kept'
    if (gained > 0 && dropRe) {
      const item = this.bot.inventory.items().find(i => dropRe.test(i.name))
      if (item) {
        try {
          await this.smoothLookAt(user.entity.position.offset(0, 1.2, 0), true)
          await this.bot.tossStack(item) // Ctrl+Q: hand the stack over
          this.holdKey('s', true)
          await sleep(600)
          this.holdKey('s', false)
          return 'delivered'
        } catch {}
      }
    }
    return 'returned'
  }

  async doGatherOre (cfg, count) {
    const gen = this.actionGen
    const bot = this.bot
    const want = Math.max(1, Math.min(64, Math.floor(count) || cfg.defaultCount))
    const dropCount = () => this.countItem(cfg.dropRe)
    const before = dropCount()
    const gained = () => dropCount() - before
    if (this.follow) this.stopFollow()
    this._ironTask = true // nested chop/mine/craft must not run home
    const user0 = this.nearestEntity(null, { playersOnly: true })
    const state = {
      anchor: (user0 ? user0.entity.position : bot.entity.position).clone(),
      maxRadius: 96,
      visited: [],
      heading: Math.random() * Math.PI * 2,
      lastTorchAt: 0,
      stuckSteps: 0
    }
    const deadline = Date.now() + 8 * 60 * 1000
    let lastProgressAt = Date.now()
    let exploreSteps = 0
    let dug = 0
    const tried = new Set()
    let outcome = null
    try {
      this.botChat(`${cfg.label}を探しに行くね！目標は${want}個だよ⛏`)
      const prep = await this.ensurePickaxe(cfg.minRank, gen)
      if (gen !== this.actionGen) return `${cfg.label}集めは新しい指示で中断したよ`
      if (!prep.ok) {
        outcome = `${cfg.label}を掘れなかったよ。${prep.reason}`
        return outcome
      }
      log('[java] gather', cfg.key, 'want', want, 'pickaxe', prep.pickaxe)
      while (gained() < want && this.spawned && gen === this.actionGen) {
        if (Date.now() > deadline || exploreSteps > 14 || state.stuckSteps > 5) break
        if (bot.health != null && bot.health <= 4) {
          outcome = `体力が${Math.round(bot.health)}まで減ったから、${cfg.label}は${gained()}個で帰るね💦`
          break
        }
        // Defend first (hostiles only, never players), then work.
        if (this.nearestEntity(null, { hostileOnly: true, maxDistance: 5 })) {
          await this.defendSelf(gen)
          if (gen !== this.actionGen) break
          continue
        }
        await this.maybePlaceTorch(state)
        const candidates = this.findExposedOre(cfg, tried)
        if (!candidates.length) {
          exploreSteps++
          if (Date.now() - lastProgressAt > 60000) {
            lastProgressAt = Date.now()
            this.botChat(`${cfg.label}はまだ${gained()}/${want}個。洞窟や岩肌を探してるよ🔍`)
          }
          await this.exploreStep(state, gen)
          continue
        }
        let progressed = false
        for (const { p } of candidates.slice(0, 4)) {
          if (gained() >= want || gen !== this.actionGen || !this.spawned) break
          tried.add(`${p.x},${p.y},${p.z}`)
          if (this.nearestEntity(null, { hostileOnly: true, maxDistance: 5 })) break
          // The pickaxe may have broken: re-prepare, never dig ore
          // with a too-weak tool and waste the drop.
          if (!(await this.equipPickaxeAtLeast(cfg.minRank))) {
            const again = await this.ensurePickaxe(cfg.minRank, gen)
            if (!again.ok) {
              outcome = `${cfg.label}は${gained()}個掘れたけど、ツルハシが壊れて続けられないよ。${again.reason}`
              break
            }
            await this.equipPickaxeAtLeast(cfg.minRank)
          }
          const me = bot.entity.position
          const standingOnIt = Math.floor(me.x) === p.x && Math.floor(me.z) === p.z &&
            p.y === Math.floor(me.y) - 1
          if (standingOnIt) {
            await this.doGoto(p.x + 2.5, me.y, p.z + 0.5, 0.8) // step aside, no straight-down dig
          } else if (me.distanceTo(p.offset(0.5, 0.5, 0.5)) > 3.5) {
            await this.doGoto(p.x + 0.5, p.y, p.z + 0.5, 2.4)
          }
          if (gen !== this.actionGen) break
          let block = bot.blockAt(p)
          if (!block || !cfg.blocks.includes(block.name)) continue
          if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4.5) continue
          const now = bot.entity.position
          if (Math.floor(now.x) === p.x && Math.floor(now.z) === p.z &&
              p.y === Math.floor(now.y) - 1) continue
          if (!this.visibleBlockPoint(block)) {
            // Occluded: step around for a clear view, never dig through.
            let cleared = false
            for (const [ox, oz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
              await this.doGoto(p.x + ox + 0.5, p.y, p.z + oz + 0.5, 0.9)
              block = bot.blockAt(p)
              if (block && this.visibleBlockPoint(block)) { cleared = true; break }
            }
            if (!cleared) continue
          }
          if (!(await this.digVisible(block))) continue // cursor + occlusion checked
          dug++
          progressed = true
          await sleep(400)
          await this.pickupNearby(10)
          if (gained() > 0 && gained() < want && Date.now() - lastProgressAt > 45000) {
            lastProgressAt = Date.now()
            this.botChat(`${cfg.label} ${gained()}/${want}個ゲット！⛏`)
          }
        }
        if (outcome) break
        if (!progressed && gen === this.actionGen) {
          exploreSteps++
          await this.exploreStep(state, gen)
        }
      }
      if (gen !== this.actionGen) return `${cfg.label}集めは新しい指示で中断したよ（${gained()}個持ってるよ）`
      const got = gained()
      const delivered = await this.returnAndDeliver(cfg.dropRe, got, gen)
      if (outcome) return outcome
      if (got >= want) {
        return delivered === 'delivered'
          ? `${cfg.label}を${got}個掘ってきたよ！近くに落としたから拾ってね✨`
          : `${cfg.label}を${got}個掘ってきたよ！持ってるから声かけてね✨`
      }
      if (got > 0) {
        return delivered === 'delivered'
          ? `${cfg.label}は${got}/${want}個まで掘れたよ。近くに落としたから拾ってね！（これ以上は近くで見つからなかったよ）`
          : `${cfg.label}は${got}/${want}個まで掘れたよ。持ってるから声かけてね！`
      }
      return `${cfg.label}は近くや洞窟の入口で見つからなかったよ💦 もっと遠くまで行くか、場所を教えてね`
    } catch (e) {
      return `${cfg.label}集めでエラーになったよ（${gained()}個持ってるよ）: ${e.message}`
    } finally {
      this._ironTask = false
      this.clearControls()
      if (this.spawned && gen === this.actionGen) this.startFollow()
    }
  }

  // Food errand: dropped food, berry bushes / melons, then hunting
  // passive animals (never players). Raw meat is reported as raw.
  async doGatherFood (count = 3) {
    const gen = this.actionGen
    const bot = this.bot
    const want = Math.max(1, Math.min(16, Math.floor(count) || 3))
    const foodRe = /bread|apple|beef|porkchop|chicken|carrot|potato|melon|berries|stew|cooked|mutton|rabbit|cod|salmon|cookie|pie|kelp|sweet_berries/
    const before = this.countItem(foodRe)
    const gained = () => this.countItem(foodRe) - before
    if (this.follow) this.stopFollow()
    this._ironTask = true
    const user0 = this.nearestEntity(null, { playersOnly: true })
    const state = {
      anchor: (user0 ? user0.entity.position : bot.entity.position).clone(),
      maxRadius: 80, visited: [], heading: Math.random() * Math.PI * 2,
      lastTorchAt: 0, stuckSteps: 0
    }
    const deadline = Date.now() + 5 * 60 * 1000
    let steps = 0
    try {
      this.botChat(`食料を探してくるね！目標は${want}個だよ🍖`)
      while (gained() < want && this.spawned && gen === this.actionGen &&
             Date.now() < deadline && steps < 10) {
        if (this.nearestEntity(null, { hostileOnly: true, maxDistance: 5 })) {
          await this.defendSelf(gen)
          continue
        }
        await this.pickupNearby(16)
        if (gained() >= want) break
        // Berry bush / melon block nearby?
        const plantIds = ['sweet_berry_bush', 'melon']
          .map(n => bot.registry?.blocksByName?.[n]?.id).filter(id => id != null)
        const plant = plantIds.length
          ? bot.findBlock({ matching: plantIds, maxDistance: 40 }) : null
        if (plant) {
          await this.doGoto(plant.position.x + 0.5, plant.position.y, plant.position.z + 0.5, 2.2)
          const block = bot.blockAt(plant.position)
          if (block && bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= 4.5) {
            if (block.name === 'sweet_berry_bush') {
              await this.activateVisible(block, async (b) => { await bot.activateBlock(b) })
            } else {
              await this.digVisible(block)
            }
            await sleep(400)
            await this.pickupNearby(10)
            steps++
            continue
          }
        }
        // Passive animal nearby?
        const prey = Object.values(bot.entities || {})
          .filter(e => e && e.position && ['pig', 'cow', 'chicken', 'sheep', 'rabbit'].includes(e.name))
          .sort((a, b) => bot.entity.position.distanceTo(a.position) -
            bot.entity.position.distanceTo(b.position))[0]
        if (prey && bot.entity.position.distanceTo(prey.position) <= 40) {
          const weapon = bot.inventory.items()
            .filter(i => /(_sword|_axe)$/.test(i.name))[0]
          if (weapon && bot.heldItem?.name !== weapon.name) {
            try { await this.selectItem(weapon, 'hand') } catch {}
          }
          for (let i = 0; i < 24 && gen === this.actionGen && this.spawned; i++) {
            const cur = Object.values(bot.entities || {}).find(e => e && e.id === prey.id && e.position)
            if (!cur) break
            const d = bot.entity.position.distanceTo(cur.position)
            const aim = cur.position.offset(0, (cur.height || 1) * 0.8, 0)
            await this.smoothLookAt(aim, false, 0.5).catch(() => {})
            this.holdKey('w', d > 2.6)
            this.holdKey('ctrl', d > 6)
            if (d <= 3.2 && Math.abs(this.yawDiffTo(aim)) < 0.55) await this.attackVisible(cur)
            await sleep(400)
          }
          this.clearControls()
          await sleep(400)
          await this.pickupNearby(12)
          steps++
          continue
        }
        steps++
        await this.exploreStep(state, gen)
      }
      if (gen !== this.actionGen) return `食料探しは新しい指示で中断したよ（${gained()}個持ってるよ）`
      const got = gained()
      const delivered = await this.returnAndDeliver(foodRe, got, gen)
      if (got >= want) {
        return delivered === 'delivered'
          ? `食料を${got}個集めてきたよ！近くに落としたから拾ってね🍖（生のものは焼いてね）`
          : `食料を${got}個集めてきたよ！持ってるから声かけてね🍖`
      }
      if (got > 0) return `食料は${got}/${want}個まで集められたよ。持ってるから声かけてね🍖`
      return '食料が近くで見つからなかったよ💦 動物やベリーのある場所を教えてね'
    } catch (e) {
      return `食料探しでエラーになったよ（${gained()}個持ってるよ）: ${e.message}`
    } finally {
      this._ironTask = false
      this.clearControls()
      if (this.spawned && gen === this.actionGen) this.startFollow()
    }
  }

  // gather <resource> [n]: ore / wood / stone / food errands.
  async doGather (resource, count) {
    const key = String(resource || '').toLowerCase()
    if (key === 'food') return this.doGatherFood(count)
    if (key === 'wood' || key === 'log') {
      const gen = this.actionGen
      const before = this.countItem(/(_log|_stem)$/)
      this._ironTask = true
      try {
        const r = await this.doChop(count || 8)
        const got = this.countItem(/(_log|_stem)$/) - before
        if (gen !== this.actionGen) return `木集めは新しい指示で中断したよ（${got}個持ってるよ）`
        const delivered = await this.returnAndDeliver(/(_log|_stem)$/, got, gen)
        return got > 0
          ? (delivered === 'delivered'
              ? `木を${got}個集めてきたよ！近くに落としたから拾ってね🪵`
              : `木を${got}個集めてきたよ！持ってるから声かけてね🪵`)
          : `木を集められなかったよ💦 (${r})`
      } finally {
        this._ironTask = false
        if (this.spawned && gen === this.actionGen) this.startFollow()
      }
    }
    if (key === 'stone' || key === 'cobble' || key === 'cobblestone') {
      const gen = this.actionGen
      const before = this.countItem(/^(cobblestone|cobbled_deepslate)$/)
      this._ironTask = true
      try {
        const prep = await this.ensurePickaxe(1, gen)
        if (!prep.ok) return `石を集められなかったよ。${prep.reason}`
        await this.equipPickaxeAtLeast(1)
        const r = await this.doMine(count || 16)
        const got = this.countItem(/^(cobblestone|cobbled_deepslate)$/) - before
        if (gen !== this.actionGen) return `石集めは新しい指示で中断したよ（${got}個持ってるよ）`
        const delivered = await this.returnAndDeliver(/^(cobblestone|cobbled_deepslate)$/, got, gen)
        return got > 0
          ? (delivered === 'delivered'
              ? `石を${got}個集めてきたよ！近くに落としたから拾ってね🪨`
              : `石を${got}個集めてきたよ！持ってるから声かけてね🪨`)
          : `石を集められなかったよ💦 (${r})`
      } finally {
        this._ironTask = false
        if (this.spawned && gen === this.actionGen) this.startFollow()
      }
    }
    const cfg = ORES[key]
    if (!cfg) return `unknown resource ${resource} (iron|coal|copper|gold|redstone|lapis|diamond|emerald|wood|stone|food)`
    return this.doGatherOre(cfg, count)
  }

  // Scan loaded chunks/entities for a village or a surface lava lake.
  // This only reads data the server already sent; it never moves the bot.
  scanScoutArea (anchor) {
    const bot = this.bot
    if (!this.spawned || !bot?.entity) return null
    const me = bot.entity.position
    const entities = Object.values(bot.entities || {}).filter(e => e && e !== bot.entity && e.position)
    const entityPositions = name => entities
      .filter(e => e.name === name)
      .map(e => ({ x: e.position.x, y: e.position.y, z: e.position.z, name: e.name }))
    const workstationNames = new Set([
      'composter', 'lectern', 'cartography_table', 'fletching_table',
      'smithing_table', 'grindstone', 'stonecutter', 'blast_furnace',
      'smoker', 'brewing_stand', 'cauldron', 'loom', 'barrel'
    ])
    const farmNames = new Set([
      'farmland', 'wheat', 'carrots', 'potatoes', 'beetroots',
      'pumpkin_stem', 'melon_stem', 'attached_pumpkin_stem', 'attached_melon_stem'
    ])
    const houseNames = new Set([
      'cobblestone', 'mossy_cobblestone', 'glass_pane', 'torch', 'wall_torch',
      'oak_fence', 'spruce_fence', 'acacia_fence', 'birch_fence',
      'dark_oak_fence', 'jungle_fence', 'mangrove_fence', 'cherry_fence'
    ])
    const wanted = name =>
      name === 'bell' || name === 'hay_block' || workstationNames.has(name) ||
      farmNames.has(name) || houseNames.has(name) || name.endsWith('_bed') ||
      name.endsWith('_door') || name.endsWith('_trapdoor')
    const ids = []
    for (const [name, block] of Object.entries(bot.registry?.blocksByName || {})) {
      if (wanted(name)) ids.push(block.id)
    }
    const evidence = {
      villagers: entityPositions('villager'),
      ironGolems: entityPositions('iron_golem'),
      bells: [], workstations: [], beds: [], farms: [], hay: [], houses: []
    }
    const foundBlocks = ids.length
      ? (bot.findBlocks({ matching: [...new Set(ids)], maxDistance: 64, count: 320 }) || [])
      : []
    for (const p of foundBlocks) {
      const block = bot.blockAt(p)
      if (!block) continue
      const item = { x: p.x, y: p.y, z: p.z, name: block.name }
      if (block.name === 'bell') evidence.bells.push(item)
      else if (workstationNames.has(block.name)) evidence.workstations.push(item)
      else if (block.name.endsWith('_bed')) evidence.beds.push(item)
      else if (farmNames.has(block.name)) evidence.farms.push(item)
      else if (block.name === 'hay_block') evidence.hay.push(item)
      else if (houseNames.has(block.name) || block.name.endsWith('_door') ||
        block.name.endsWith('_trapdoor')) evidence.houses.push(item)
    }
    const village = evaluateVillageEvidence(evidence)

    const lavaId = bot.registry?.blocksByName?.lava?.id
    const lavaPositions = lavaId == null ? []
      : (bot.findBlocks({ matching: lavaId, maxDistance: 80, count: 512 }) || [])
    const surfaceLava = []
    for (const p of lavaPositions) {
      const block = bot.blockAt(p)
      const above = bot.blockAt(p.offset(0, 1, 0))
      if (!block || block.name !== 'lava' || !above) continue
      if (!['air', 'cave_air'].includes(above.name)) continue
      const skyLight = block.skyLight ?? above.skyLight
      // A surface lake is open to the sky. The y floor also rejects
      // ordinary cave pools when sky-light data is unavailable.
      if (p.y < 52) continue
      if (skyLight != null && skyLight < 8) continue
      surfaceLava.push({ x: p.x, y: p.y, z: p.z })
    }
    const lavaCluster = clusterSurfaceLava(surfaceLava)
      .find(c => c.count >= 8 && c.width >= 3 && c.depth >= 3) || null
    const base = anchor || me
    const describe = (kind, center, evidenceText, extra = {}) => {
      const dir = scoutDirection(base, center)
      return {
        found: true,
        kind,
        center,
        directionFromAnchor: dir.label,
        distanceFromAnchor: dir.distance,
        evidence: evidenceText,
        botPosition: roundPos(me),
        ...extra
      }
    }
    if (village) {
      const c = village.counts
      return describe('village', village.center,
        `村人${c.villagers}人、アイアンゴーレム${c.ironGolems}体、ベル${c.bells}個、` +
        `職業ブロック${c.workstations}個、ベッド${c.beds}個、畑・作物${c.farms}個、` +
        `干草${c.hay}個、家らしいブロック${c.houses}個`,
        { counts: c, categories: village.categories })
    }
    if (lavaCluster) {
      return describe('lava_lake', lavaCluster.center,
        `地表で空に開いた溶岩がつながって${lavaCluster.count}ブロック、` +
        `広さ約${lavaCluster.width}×${lavaCluster.depth}ブロック`,
        { lavaBlocks: lavaCluster.count, width: lavaCluster.width, depth: lavaCluster.depth })
    }
    return {
      found: false,
      botPosition: roundPos(me),
      nearbyEvidence: {
        villagers: evidence.villagers.length,
        ironGolems: evidence.ironGolems.length,
        bells: evidence.bells.length,
        workstations: evidence.workstations.length,
        beds: evidence.beds.length,
        farms: evidence.farms.length,
        hay: evidence.hay.length,
        houses: evidence.houses.length,
        surfaceLavaBlocks: surfaceLava.length,
        largestSurfaceLavaCluster: clusterSurfaceLava(surfaceLava)[0]?.count || 0
      }
    }
  }

  scoutHazardAhead () {
    try {
      const bot = this.bot
      const yaw = bot.entity.yaw
      const fx = -Math.sin(yaw); const fz = -Math.cos(yaw)
      const me = bot.entity.position
      for (const dist of [1.1, 2.1]) {
        const base = me.offset(fx * dist, 0, fz * dist).floored()
        for (const dy of [1, 0, -1, -2]) {
          const block = bot.blockAt(base.offset(0, dy, 0))
          if (!block) continue
          if (['lava', 'fire', 'soul_fire', 'magma_block', 'cactus',
            'sweet_berry_bush', 'powder_snow'].includes(block.name)) return block.name
          if (block.name === 'water' && dy >= -1) return 'water'
        }
      }
    } catch {}
    return null
  }

  // Walk one scout leg with WASD/Space/Ctrl only, scanning as new chunks
  // load. Returns {status:'arrived'|'found'|'stuck'|'low-health'|...}.
  async scoutWalkTo (goal, ctx) {
    const bot = this.bot
    const segmentDeadline = Math.min(ctx.deadline, Date.now() + 50000)
    let lastScanAt = 0
    let bestFlat = Infinity
    let lastProgressAt = Date.now()
    let detourUntil = 0
    let detourSide = 'left'
    try {
      while (this.spawned && ctx.gen === this.actionGen && Date.now() < segmentDeadline) {
        const me = bot.entity.position
        const flat = Math.hypot(goal.x - me.x, goal.z - me.z)
        if (flat < 3) return { status: 'arrived' }
        if (flat < bestFlat - 2) { bestFlat = flat; lastProgressAt = Date.now() }
        if (Date.now() - lastProgressAt > 9000 && bot.entity.onGround &&
            shouldPillar({
              vertical: Math.max(goal.y, ctx.anchor?.y || goal.y) - me.y,
              flat, stalled: true,
              hasBlock: Boolean(choosePillarItem(bot.inventory.items()))
            })) {
          this.releaseAllKeys()
          const r = await this.pillarUp(1, { gen: ctx.gen })
          log('[java] scout pillar:', r)
          lastProgressAt = Date.now()
          continue
        }
        if (Date.now() - lastProgressAt > 16000) return { status: 'stuck' }
        if (Math.hypot(me.x - ctx.anchor.x, me.z - ctx.anchor.z) > ctx.maxRadius + 20) {
          return { status: 'radius' }
        }
        if (ctx.scan && Date.now() - lastScanAt >= 5000) {
          lastScanAt = Date.now()
          const hit = ctx.scan()
          if (hit?.found) return { status: 'found', hit }
        }
        if (!ctx.retreat && bot.health != null && bot.health <= 12) {
          return { status: 'low-health' }
        }
        const hostile = this.nearestEntity(null, { hostileOnly: true, maxDistance: 5 })
        if (hostile) {
          this.clearControls()
          await this.defendSelf(ctx.gen, 12000)
          if (ctx.gen !== this.actionGen) return { status: 'interrupted' }
          if (!ctx.retreat && bot.health != null && bot.health <= 12) {
            return { status: 'low-health' }
          }
          lastProgressAt = Date.now()
          continue
        }
        const feet = bot.blockAt(me)
        const head = bot.blockAt(me.offset(0, 1.4, 0))
        if (feet?.name === 'water' || head?.name === 'water') {
          const shore = this.findShore()
          const swimGoal = shore || goal
          await this.smoothLookAt({ x: swimGoal.x, y: me.y + 1.2, z: swimGoal.z })
          this.holdKey('space', true)
          this.holdKey('w', true)
          this.holdKey('ctrl', false)
          await sleep(200)
          continue
        }
        await this.smoothLookAt({ x: goal.x, y: me.y + 1.6, z: goal.z })
        this.checkStuck(true)
        const hazard = this.scoutHazardAhead()
        const cliff = bot.entity.onGround && this.cliffAhead()
        if ((hazard || cliff) && Date.now() >= detourUntil) {
          detourSide = detourSide === 'left' ? 'right' : 'left'
          detourUntil = Date.now() + 1100
          if (ctx.state) ctx.state.hazardDetours++
        }
        const detouring = Date.now() < detourUntil
        this.applyDetour()
        this.holdKey('a', detouring && detourSide === 'left')
        this.holdKey('d', detouring && detourSide === 'right')
        this.holdKey('w', !detouring)
        this.holdKey('ctrl', !detouring && flat > 10 && bot.entity.onGround)
        const front = bot.blockAtCursor(1.2)
        if (bot.entity.onGround && (front || detouring || flat > 10)) this.doJump()
        await sleep(150)
      }
      if (ctx.gen !== this.actionGen) return { status: 'interrupted' }
      if (!this.spawned) return { status: 'disconnected' }
      return { status: Date.now() >= ctx.deadline ? 'deadline' : 'stuck' }
    } finally {
      this.clearControls()
      this.detour = null
    }
  }

  async doScoutVillageLava (minutes = 9, maxRadius = 288) {
    const bot = this.bot
    const gen = this.actionGen
    const limitMinutes = Math.max(1, Math.min(10, Number(minutes) || 9))
    const radius = Math.max(64, Math.min(320, Number(maxRadius) || 288))
    const anchor = bot.entity.position.clone()
    const startedAt = Date.now()
    const deadline = startedAt + limitMinutes * 60 * 1000
    const state = {
      active: true,
      startedAt,
      deadline,
      anchor: roundPos(anchor),
      maxRadius: radius,
      position: roundPos(anchor),
      health: bot.health,
      scans: 0,
      waypoints: 0,
      hazardDetours: 0,
      furthestFromAnchor: 0,
      bounds: { minX: anchor.x, maxX: anchor.x, minZ: anchor.z, maxZ: anchor.z },
      headings: [],
      userSeen: false,
      lastScan: null,
      result: null
    }
    this.scout = state
    if (this.follow) this.stopFollow()
    this.wantFollow = true // handleCommand resumes follow when done
    const updateState = () => {
      const me = bot.entity.position
      state.position = roundPos(me)
      state.health = bot.health
      state.furthestFromAnchor = Math.max(state.furthestFromAnchor,
        Math.round(Math.hypot(me.x - anchor.x, me.z - anchor.z)))
      state.bounds.minX = Math.min(state.bounds.minX, Math.floor(me.x))
      state.bounds.maxX = Math.max(state.bounds.maxX, Math.ceil(me.x))
      state.bounds.minZ = Math.min(state.bounds.minZ, Math.floor(me.z))
      state.bounds.maxZ = Math.max(state.bounds.maxZ, Math.ceil(me.z))
      if (this.nearestEntity(null, { playersOnly: true })) state.userSeen = true
    }
    const scan = () => {
      updateState()
      state.scans++
      const hit = this.scanScoutArea(anchor)
      state.lastScan = hit
      return hit
    }
    const finish = async (result) => {
      updateState()
      this.clearControls()
      result.anchor = roundPos(anchor)
      result.elapsedSeconds = Math.round((Date.now() - startedAt) / 1000)
      result.explored = {
        maxRadius: radius,
        furthestFromAnchor: state.furthestFromAnchor,
        bounds: state.bounds,
        headings: state.headings,
        waypoints: state.waypoints,
        scans: state.scans,
        hazardDetours: state.hazardDetours
      }
      result.botPosition = roundPos(bot.entity.position)
      result.health = bot.health
      result.userSeen = state.userSeen
      state.active = false
      state.result = result
      const label = result.kind === 'village' ? '村'
        : result.kind === 'lava_lake' ? '溶岩湖' : null
      const summary = result.found
        ? `${label}を見つけました。座標 x=${result.center.x}, y=${result.center.y}, z=${result.center.z}` +
          `（開始地点から${result.directionFromAnchor}へ約${result.distanceFromAnchor}ブロック）。根拠: ${result.evidence}`
        : `村も溶岩湖も見つかりませんでした。開始地点から最大約${state.furthestFromAnchor}ブロック、 ` +
          `${state.headings.join('・') || '周辺'}を探索しました。現在地 x=${result.botPosition.x}, y=${result.botPosition.y}, z=${result.botPosition.z} です。`
      return `${summary} JSON:${JSON.stringify(result)}`
    }
    try {
      this.botChat('村か溶岩湖を探しに行きます。見つけたら座標をお知らせしますね。')
      const initial = scan()
      if (initial?.found) return await finish(initial)
      // Expanding square spiral: E, N, W, S with growing legs. This
      // covers new chunks in every direction without coordinate warps.
      const dirs = [
        { label: '東', x: 1, z: 0 }, { label: '北', x: 0, z: -1 },
        { label: '西', x: -1, z: 0 }, { label: '南', x: 0, z: 1 }
      ]
      let cursor = { x: anchor.x, z: anchor.z }
      let leg = 64
      let dirIndex = 0
      let lastProgressChatAt = Date.now()
      while (this.spawned && gen === this.actionGen && Date.now() < deadline) {
        const dir = dirs[dirIndex % dirs.length]
        if (!state.headings.includes(dir.label)) state.headings.push(dir.label)
        let remaining = leg
        while (remaining > 0 && this.spawned && gen === this.actionGen && Date.now() < deadline) {
          const step = Math.min(32, remaining)
          let gx = cursor.x + dir.x * step
          let gz = cursor.z + dir.z * step
          const fromAnchor = Math.hypot(gx - anchor.x, gz - anchor.z)
          if (fromAnchor > radius) {
            const scale = radius / fromAnchor
            gx = anchor.x + (gx - anchor.x) * scale
            gz = anchor.z + (gz - anchor.z) * scale
          }
          const goal = { x: gx, y: bot.entity.position.y, z: gz }
          state.waypoints++
          const walked = await this.scoutWalkTo(goal, {
            gen, deadline, anchor, maxRadius: radius, scan, state
          })
          updateState()
          cursor = { x: bot.entity.position.x, z: bot.entity.position.z }
          if (walked.status === 'found') return await finish(walked.hit)
          if (walked.status === 'interrupted') {
            return await finish({ found: false, reason: 'interrupted' })
          }
          if (walked.status === 'disconnected') {
            return await finish({ found: false, reason: 'disconnected' })
          }
          if (walked.status === 'low-health') {
            this.botChat('体力が減ったので、開始地点の方へ戻ります。')
            await this.scoutWalkTo(
              { x: anchor.x, y: anchor.y, z: anchor.z },
              { gen, deadline: Math.min(deadline + 60000, Date.now() + 90000),
                anchor, maxRadius: radius + 32, scan: null, state, retreat: true })
            return await finish({ found: false, reason: 'low-health-retreat' })
          }
          if (walked.status === 'stuck' || walked.status === 'radius') break
          remaining -= step
          if (Date.now() - lastProgressChatAt >= 60000) {
            lastProgressChatAt = Date.now()
            this.botChat(`まだ探索中です。開始地点から約${state.furthestFromAnchor}ブロックまで来ました。`)
          }
        }
        dirIndex++
        if (dirIndex % 2 === 0) leg += 64
        if (leg > radius * 2 + 128) break
      }
      const finalScan = scan()
      if (finalScan?.found) return await finish(finalScan)
      return await finish({
        found: false,
        reason: gen !== this.actionGen ? 'interrupted' : 'not-found-within-limit',
        lastScan: finalScan?.nearbyEvidence || null
      })
    } catch (e) {
      return await finish({ found: false, reason: `error: ${e.message}` })
    } finally {
      this.clearControls()
      if (state.active) state.active = false
    }
  }


  async doGoto (x, y, z, tolerance = 1.2) {
    // Terrain-aware local navigation. A* over loaded blocks only picks
    // waypoints; movement itself is still virtual W/A/D/Ctrl/Space and
    // mouse look. Replan as chunks/terrain change or when progress
    // stalls. navigationDepth stops the follow timer (which clears W
    // when renren is absent) from cancelling this movement every tick.
    const Vec3 = require('vec3')
    const goal = new Vec3(x, y, z)
    const gen = this.actionGen
    const initialFlat = Math.hypot(goal.x - this.bot.entity.position.x,
      goal.z - this.bot.entity.position.z)
    const deadline = Date.now() + Math.max(45000, Math.min(150000, initialFlat * 3500))
    let path = null
    let waypoint = 0
    let plannedAt = 0
    let bestFlat = initialFlat
    let lastProgressAt = Date.now()
    let detourUntil = 0
    let detourSide = 'left'
    let pillarAttempts = 0
    let noPathSince = 0
    this.navigationDepth++
    try {
      while (Date.now() < deadline && this.spawned && gen === this.actionGen) {
        const me = this.bot.entity.position
        const flat = Math.hypot(goal.x - me.x, goal.z - me.z)
        if (flat < tolerance && Math.abs(goal.y - me.y) < 2.6) {
          return `arrived near ${x},${y},${z}`
        }
        if (flat < bestFlat - 0.8) { bestFlat = flat; lastProgressAt = Date.now() }
        const stalled = Date.now() - lastProgressAt > 5500
        if (!path || waypoint >= path.length || Date.now() - plannedAt > 5000 || stalled) {
          path = findWalkPath(
            pos => this.bot.blockAt(new Vec3(pos.x, pos.y, pos.z)),
            me, goal)
          waypoint = 0
          plannedAt = Date.now()
          if (!path && !noPathSince) noPathSince = Date.now()
          if (path) noPathSince = 0
          const noPath = !path && Date.now() - noPathSince > 1200
          // Hole / ledge escape (also the return leg of stone and
          // ore gathering, which both come back through doGoto):
          // ordinary walking stalled or has no route and the goal
          // is well above us, so jump-place a block under our feet.
          if (this.bot.entity.onGround && shouldPillar({
            vertical: goal.y - me.y, flat, stalled, noPath,
            attempts: pillarAttempts,
            hasBlock: Boolean(choosePillarItem(this.bot.inventory.items()))
          })) {
            pillarAttempts++
            this.releaseAllKeys()
            const r = await this.pillarUp(1, { gen, targetY: goal.y })
            log('[java] goto pillar:', r)
            path = null
            plannedAt = 0
            lastProgressAt = Date.now()
            bestFlat = Math.hypot(goal.x - this.bot.entity.position.x,
              goal.z - this.bot.entity.position.z)
            continue
          }
          if (stalled) {
            detourSide = detourSide === 'left' ? 'right' : 'left'
            detourUntil = Date.now() + 800
            lastProgressAt = Date.now()
            bestFlat = flat
          }
        }
        while (path && waypoint < path.length) {
          const n = path[waypoint]
          if (Math.hypot(n.x + 0.5 - me.x, n.z + 0.5 - me.z) < 0.55 &&
              Math.abs(n.y - me.y) < 1.6) waypoint++
          else break
        }
        const node = path && waypoint < path.length ? path[waypoint] : null
        const target = node
          ? new Vec3(node.x + 0.5, node.y, node.z + 0.5)
          : goal
        await this.smoothLookAt(target.offset(0, 1.6, 0))
        const feet = this.bot.blockAt(me)
        const head = this.bot.blockAt(me.offset(0, 1.4, 0))
        const inWater = feet?.name === 'water' || head?.name === 'water'
        const detouring = Date.now() < detourUntil
        this.holdKey('a', detouring && detourSide === 'left')
        this.holdKey('d', detouring && detourSide === 'right')
        this.holdKey('w', true)
        this.holdKey('ctrl', !inWater && !detouring && flat > 9 &&
          this.bot.entity.onGround && (!node || node.y <= me.y + 0.2))
        if (inWater) this.holdKey('space', true)
        else if (this.bot.entity.onGround &&
          ((node && node.y > me.y + 0.35) || this.bot.blockAtCursor(1.2))) {
          this.doJump()
        }
        await sleep(150)
      }
      return gen !== this.actionGen ? 'goto interrupted' : 'goto timed out'
    } finally {
      this.navigationDepth = Math.max(0, this.navigationDepth - 1)
      this.holdKey('w', false)
      this.holdKey('ctrl', false)
      this.holdKey('a', false)
      this.holdKey('d', false)
      this.holdKey('space', false)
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
    const gen = this.actionGen
    const bot = this.bot
    // Return anything left in the crafting grid first.
    for (const slot of [1, 2, 3, 4]) {
      if (bot.inventory.slots[slot]) { await this.mouseClickSlot(slot, 0, 1); await sleep(200) }
    }
    if (bot.inventory.selectedItem) {
      const empty = bot.inventory.firstEmptySlotRange(9, 45)
      if (empty !== null) await this.mouseClickSlot(empty, 0, 0)
      await sleep(200)
    }
    if (gen !== this.actionGen) return null
    const ing = bot.inventory.items().find(i => ingredientRe.test(i.name))
    if (!ing) return null
    await this.mouseClickSlot(ing.slot, 0, 0) // pick up stack
    await sleep(250)
    for (const slot of gridSlots) {
      await this.mouseClickSlot(slot, 1, 0) // right-click: place 1
      await sleep(250)
    }
    // Put the rest of the stack back.
    if (bot.inventory.selectedItem) { await this.mouseClickSlot(ing.slot, 0, 0); await sleep(250) }
    const result = bot.inventory.slots[0]
    if (!result) {
      // Take ingredients back out.
      for (const slot of gridSlots) {
        if (bot.inventory.slots[slot]) { await this.mouseClickSlot(slot, 0, 1); await sleep(200) }
      }
      return null
    }
    const resultName = result.name
    await this.mouseClickSlot(0, 0, 1) // shift-click result into inventory
    await sleep(400)
    return resultName
  }

  itemNameById (id) {
    return this.bot.registry?.items?.[id]?.name || this.bot.registry?.itemsByName?.[id]?.name || String(id)
  }

  countById (id) {
    return this.bot.inventory.items().filter(i => i.type === id).reduce((a, i) => a + i.count, 0)
  }

  chooseRecipe (item) {
    const recipes = this.bot.recipesAll ? this.bot.recipesAll(item.id, null, true) : []
    if (!recipes.length) return null
    const scored = recipes.map(recipe => {
      let missing = 0
      let penalty = 0
      for (const d of recipe.delta || []) {
        if (d.count < 0) {
          missing += Math.max(0, -d.count - this.countById(d.id))
          // Stone tools/furnace have cobblestone, cobbled deepslate
          // and blackstone variants. Surface stone gathering yields
          // ordinary cobblestone, so never pick a deepslate variant
          // on a tie (that made stone_pickaxe fail with
          // "cobbled_deepslate 0/3" after mining normal stone).
          const n = this.itemNameById(d.id)
          if (n === 'cobbled_deepslate') penalty += 40
          else if (n === 'blackstone') penalty += 30
          else if (/_planks$/.test(n) && this.countById(d.id) === 0 &&
              this.countItem(/_planks$/) > 0) penalty += 5
        }
      }
      // Prefer recipes using materials already in hand (e.g. jungle planks).
      return { recipe, missing, penalty }
    }).sort((a, b) => (a.missing - b.missing) || (a.penalty - b.penalty))
    return scored[0].recipe
  }

  async ensureIngredient (id, need, depth = 0) {
    if (this.countById(id) >= need || depth > 4) return this.countById(id) >= need
    const name = this.itemNameById(id)
    if (/_planks$/.test(name)) {
      // Make planks from any log (chop first if we have none).
      while (this.countById(id) < need) {
        if (this.countItem(/(_log|_stem)$/) < 1) {
          const r = await this.doChop(1)
          log('[java] craft ensure planks chop:', r)
          if (this.countItem(/(_log|_stem)$/) < 1) break
        }
        const made = await this.manualCraft(/(_log|_stem)$/, [1])
        if (!made) break
        // manualCraft may make a different plank type than the recipe
        // variant wanted; that is fine, chooseRecipe re-scores after.
        if (made !== name) return this.countItem(/_planks$/) >= 2
      }
      return this.countById(id) >= need
    }
    // Raw materials are gathered, not treated as missing recipes.
    // This is what lets "stone sword" from an empty inventory become:
    // chop -> table -> wooden pickaxe -> mine cobble -> sword.
    if (/^(cobblestone|cobbled_deepslate|stone)$/.test(name)) {
      const haveStone = () => this.countItem(/^(cobblestone|cobbled_deepslate)$/)
      if (haveStone() < need) {
        const prep = await this.ensurePickaxe(1, this.actionGen)
        log('[java] craft ensure stone pickaxe prep:', prep)
        if (prep.ok && haveStone() < need) {
          const r = await this.doMine(need - haveStone())
          log('[java] craft ensure stone mine:', r)
        }
      }
      return haveStone() >= need
    }
    if (/(_log|_stem)$/.test(name)) {
      if (this.countById(id) < need) await this.doChop(need - this.countById(id))
      return this.countById(id) >= need
    }
    if (name === 'coal' || name === 'charcoal') {
      if (this.countItem(/^(coal|charcoal)$/) < need) {
        await this.doGather('coal', need - this.countItem(/^(coal|charcoal)$/))
      }
      return this.countItem(/^(coal|charcoal)$/) >= need
    }
    // Generic prerequisite (stick, etc.): craft it, recursively.
    const before = this.countById(id)
    const r = await this.doCraftInternal(name, depth + 1)
    log('[java] craft ensure', name, r)
    return this.countById(id) >= need || this.countById(id) > before
  }

  async openCraftingTable () {
    if (this.openWindow && String(this.openWindow.type).includes('crafting')) return this.openWindow
    const tableId = this.bot.registry?.blocksByName?.crafting_table?.id
    let block = tableId != null ? this.bot.findBlock({ matching: tableId, maxDistance: 24 }) : null
    if (!block && this.countItem(/^crafting_table$/) > 0) {
      const placed = await this.doPlaceItem('crafting_table')
      log('[java] craft place table:', placed)
      block = tableId != null ? this.bot.findBlock({ matching: tableId, maxDistance: 24 }) : null
    }
    if (!block) return null
    if (this.bot.entity.position.distanceTo(block.position) > 3.5) {
      await this.doGoto(block.position.x, block.position.y, block.position.z, 2.4)
    }
    this.clearControls()
    let window = null
    const opened = await this.activateVisible(block, async (b) => { window = await this.bot.openBlock(b) })
    if (!opened || !window) return null
    this.openWindow = window
    this.windowOpen = true
    this.clearControls()
    return window
  }

  // Generic manual crafting (2x2 inventory or 3x3 table) by window
  // clicks, following the recipe shape. bot.craft() times out through
  // ViaVersion on this server, so clicks are done by hand with waits.
  async manualCraftRecipe (recipe, useTable) {
    const gen = this.actionGen
    const bot = this.bot
    const window = useTable ? await this.openCraftingTable() : bot.inventory
    if (!window) return null
    const width = useTable ? 3 : 2
    const gridSlots = []
    for (let i = 1; i <= width * width; i++) gridSlots.push(i)
    try {
      for (const slot of gridSlots) {
        if (window.slots[slot]) { await this.mouseClickSlot(slot, 0, 1); await sleep(200) }
      }
      if (window.selectedItem) {
        const empty = window.firstEmptySlotRange(window.inventoryStart, window.inventoryEnd)
        if (empty !== null) await this.mouseClickSlot(empty, 0, 0)
        await sleep(200)
      }
      const placements = []
      if (recipe.inShape) {
        recipe.inShape.forEach((row, y) => row.forEach((ing, x) => {
          if (ing && ing.id !== -1) placements.push({ slot: 1 + x + width * y, id: ing.id, count: ing.count || 1 })
        }))
      } else if (recipe.ingredients) {
        recipe.ingredients.forEach((ing, i) => {
          if (ing && ing.id !== -1) placements.push({ slot: gridSlots[i], id: ing.id, count: ing.count || 1 })
        })
      }
      // Group by ingredient so each stack is picked up once.
      const byId = new Map()
      for (const pl of placements) {
        if (!byId.has(pl.id)) byId.set(pl.id, [])
        byId.get(pl.id).push(pl)
      }
      for (const [id, pls] of byId) {
        if (gen !== this.actionGen) throw new Error('interrupted by newer instruction')
        const source = window.findInventoryItem(id, null)
        if (!source) throw new Error(`missing ingredient ${this.itemNameById(id)}`)
        const sourceSlot = source.slot
        await this.mouseClickSlot(sourceSlot, 0, 0)
        await sleep(250)
        for (const pl of pls) {
          for (let k = 0; k < pl.count; k++) {
            await this.mouseClickSlot(pl.slot, 1, 0) // right-click: place 1
            await sleep(250)
          }
        }
        if (window.selectedItem) { await this.mouseClickSlot(sourceSlot, 0, 0); await sleep(250) }
      }
      if (gen !== this.actionGen) throw new Error('interrupted by newer instruction')
      let result = null
      for (let i = 0; i < 10; i++) {
        result = window.slots[0]
        if (result) break
        await sleep(250)
      }
      if (!result) {
        for (const slot of gridSlots) {
          if (window.slots[slot]) { await this.mouseClickSlot(slot, 0, 1); await sleep(200) }
        }
        return null
      }
      const resultName = result.name
      const resultCount = result.count
      await this.mouseClickSlot(0, 0, 1) // shift-click result into inventory
      await sleep(500)
      return { name: resultName, count: resultCount }
    } finally {
      if (useTable && window !== bot.inventory) {
        try { await bot.closeWindow(window) } catch {} // Esc
        this.openWindow = null
        this.windowOpen = false
      }
    }
  }

  async doCraftInternal (name, depth = 0) {
    const item = this.bot.registry?.itemsByName?.[name]
    if (!item) return `unknown item ${name}`
    let recipe = this.chooseRecipe(item)
    if (!recipe) return `no recipe for ${name}`
    // Make missing prerequisites first (logs -> planks -> sticks ...),
    // then re-choose the variant matching what we now hold.
    for (const d of recipe.delta || []) {
      if (d.count < 0 && this.countById(d.id) < -d.count) {
        await this.ensureIngredient(d.id, -d.count, depth)
      }
    }
    recipe = this.chooseRecipe(item) || recipe
    const missing = (recipe.delta || []).filter(d => d.count < 0 && this.countById(d.id) < -d.count)
    if (missing.length) {
      return `not enough materials for ${name}: ` +
        missing.map(d => `${this.itemNameById(d.id)} ${this.countById(d.id)}/${-d.count}`).join(', ')
    }
    const needsTable = Boolean(recipe.requiresTable ||
      (recipe.inShape && (recipe.inShape.length > 2 || recipe.inShape.some(r => r.length > 2))))
    let tableNearby = Boolean(this.bot.findBlock({
      matching: this.bot.registry?.blocksByName?.crafting_table?.id, maxDistance: 24
    }))
    if (needsTable && !tableNearby && this.countItem(/^crafting_table$/) < 1) {
      const r = await this.doCraft('crafting_table')
      log('[java] craft ensure table:', r)
      tableNearby = Boolean(this.bot.findBlock({
        matching: this.bot.registry?.blocksByName?.crafting_table?.id, maxDistance: 24
      }))
    }
    const useTable = Boolean(needsTable || tableNearby)
    const made = await this.manualCraftRecipe(recipe, useTable)
    if (!made) return `manual craft failed for ${name} (no result${useTable ? ', table' : ''})`
    // Show the result in hand for tools/weapons so completion is
    // visible in-world, not only in chat.
    if (/(_sword|_pickaxe|_axe|_shovel|_hoe|bow|shield)$/.test(made.name)) {
      const item = this.bot.inventory.items().find(i => i.name === made.name)
      if (item) { try { await this.selectItem(item, 'hand') } catch {} }
    }
    return `crafted ${made.name} x${made.count}${useTable ? ' at crafting table' : ''}`
  }

  // craft <name>: generic, with prerequisites. crafting_table and
  // planks keep their fast manual paths.
  async doCraft (name) {
    const alias = {
      table: 'crafting_table', '作業台': 'crafting_table', planks: null,
      '棒': 'stick', '木のツルハシ': 'wooden_pickaxe',
      sword: this.countItem(/^(cobblestone|cobbled_deepslate)$/) >= 2 ? 'stone_sword' : 'wooden_sword',
      pickaxe: this.countItem(/^(cobblestone|cobbled_deepslate)$/) >= 3 ? 'stone_pickaxe' : 'wooden_pickaxe',
      axe: this.countItem(/^(cobblestone|cobbled_deepslate)$/) >= 3 ? 'stone_axe' : 'wooden_axe'
    }
    const target = alias[name] !== undefined ? alias[name] : name
    const wasFollowing = this.follow || this.wantFollow
    if (this.follow) this.stopFollow()
    this.suppressFollowDepth++
    try {
      if (target === 'crafting_table') {
        if (this.countItem(/_planks$/) < 4) {
          if (this.countItem(/(_log|_stem)$/) < 1) {
            const r = await this.doChop(1)
            log('[java] craft auto-chop:', r)
          }
          const made = await this.manualCraft(/(_log|_stem)$/, [1])
          if (!made) return 'manual planks craft failed (no result)'
        }
        const made = await this.manualCraft(/_planks$/, [1, 2, 3, 4])
        return made === 'crafting_table' ? 'crafted crafting_table x1' : `manual table craft failed (result=${made})`
      }
      if (!target) { // planks from any log
        if (this.countItem(/(_log|_stem)$/) < 1) return 'no log in inventory'
        const made = await this.manualCraft(/(_log|_stem)$/, [1])
        return made ? `crafted ${made}` : 'manual planks craft failed'
      }
      return await this.doCraftInternal(target, 0)
    } catch (e) {
      return `craft failed: ${e.message}`
    } finally {
      this.suppressFollowDepth = Math.max(0, this.suppressFollowDepth - 1)
      this.windowOpen = Boolean(this.openWindow)
      if (wasFollowing && this.spawned && !this.pendingInstruction) this.startFollow()
    }
  }

  // Place an inventory block on the ground next to us (near the user
  // when following). Tries the 4 neighbouring ground blocks.
  async doPlaceItem (name) {
    const item = this.bot.inventory.items().find(i => i.name === name || i.name.includes(name))
    if (!item) return `no ${name} in inventory`
    const wasFollowing = this.follow
    if (wasFollowing) this.stopFollow()
    this.clearControls()
    try {
      await this.selectItem(item, 'hand')
      await sleep(300)
      const Vec3 = require('vec3')
      const me = this.bot.entity.position.floored()
      const candidates = []
      for (let r = 1; r <= 2; r++) {
        for (let dx = -r; dx <= r; dx++) {
          for (let dz = -r; dz <= r; dz++) {
            if (Math.max(Math.abs(dx), Math.abs(dz)) !== r) continue
            candidates.push([dx, dz])
          }
        }
      }
      let lastError = null
      for (const [dx, dz] of candidates) {
        const targetPos = me.offset(dx, 0, dz)
        const ref = this.bot.blockAt(me.offset(dx, -1, dz))
        const above = this.bot.blockAt(targetPos)
        if (!ref || ref.name === 'air' || ref.boundingBox !== 'block') continue
        if (!above || !(above.name === 'air' || above.name.endsWith('_grass') || above.name === 'snow')) continue
        // Nobody (user/bot/mob) standing in the target cell.
        const occupied = Object.values(this.bot.entities || {}).some(e => e && e.position &&
          Math.floor(e.position.x) === targetPos.x && Math.floor(e.position.z) === targetPos.z &&
          e.position.y > targetPos.y - 1 && e.position.y < targetPos.y + 2)
        if (occupied) continue
        // Place only with the cursor on the ref block's top face and
        // nothing occluding it.
        try {
          if (!(await this.placeVisible(ref, new Vec3(0, 1, 0)))) continue
        } catch (e) { lastError = e.message; continue }
        await sleep(400)
        const placed = this.bot.blockAt(targetPos)
        if (placed && placed.name === item.name) {
          return `placed ${item.name} at ${targetPos.x},${targetPos.y},${targetPos.z}`
        }
        lastError = `server refused to place ${item.name} at (${targetPos.x}, ${targetPos.y}, ${targetPos.z})`
      }
      return `place failed: ${lastError || `no empty ground spot next to me to place ${item.name}`}`
    } catch (e) {
      return `place failed: ${e.message}`
    } finally {
      if (wasFollowing && this.spawned) this.startFollow()
    }
  }

  async doDrop (name) {
    const pos = this.bot.entity.position
    this.recentDrops = [...(this.recentDrops || []).filter(q => Date.now() - q.at < 120000),
      { x: pos.x, y: pos.y, z: pos.z, at: Date.now() }]
    const items = this.bot.inventory.items()
    if (!items.length) return 'nothing to drop'
    if (!name || name === 'held') {
      const held = this.bot.heldItem
      if (!held) return 'nothing in hand'
      await this.bot.tossStack(held) // Ctrl+Q: drop stack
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
    if (held) { await this.selectItem(held, 'off-hand'); return `moved ${held.name} to off-hand` }
    if (off) { await this.selectItem(off, 'hand'); return `moved ${off.name} to main hand` }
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
    this.clearControls()
    const opened = await this.activateVisible(block, async (b) => {
      if (name.includes('chest') || name.includes('barrel') || name.includes('shulker')) {
        this.openWindow = await this.bot.openChest(b)
      } else {
        this.openWindow = await this.bot.openBlock(b)
      }
    })
    if (!opened) return `${block.name} is occluded by a block in front, not opening through it`
    this.windowOpen = true
    this.clearControls() // stay here while open; follow must not approach
    return `opened ${block.name}`
  }

  doCloseWindow () {
    this.pressEsc()
    this.openWindow = null
    this.windowOpen = false
    return 'closed window'
  }

  async doShoot (filter) {
    const bow = this.bot.inventory.items().find(i => i.name === 'bow' || i.name === 'crossbow')
    if (!bow) return 'no bow in inventory'
    const t = this.nearestEntity(filter, { hostileOnly: true })
    await this.selectItem(bow, 'hand')
    if (t) {
      if (!this.entityVisiblePoint(t.entity)) return `${t.entity.name} is occluded by a block, not shooting through it`
      this.focusDepth++
      try { await this.aimAt(t.entity.position.offset(0, (t.entity.height || 1.8) * 0.7, 0)) } finally { this.focusDepth-- }
      if (!this.entityVisiblePoint(t.entity)) return `${t.entity.name} moved behind a block, not shooting`
    }
    await this.holdRightClick(1200) // hold right click to draw & loose
    return t ? `shot at ${t.entity.name}` : 'shot (no target)'
  }

  async doGuard (on) {
    if (!on) { this.releaseRightClick(); return 'guard off' }
    const shield = this.bot.inventory.items().find(i => i.name === 'shield')
    if (!shield) return 'no shield in inventory'
    await this.selectItem(shield, 'off-hand')
    this.bot.activateItem(true) // hold right click (shield)
    return 'guarding with shield'
  }

  doSwim (seconds) {
    // Hold jump to float/swim up for a while.
    this.holdKey('space', true)
    this.holdKey('w', true)
    setTimeout(() => { this.holdKey('space', false); this.holdKey('w', false) }, seconds * 1000)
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
    if (!(await this.activateVisible(block, async (b) => { await this.bot.activateBlock(b) }))) {
      return `${block.name} is occluded by a block in front, not using through it`
    }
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
    if (!(await this.activateVisible(block, async (b) => { await this.bot.sleep(b) }))) {
      return 'bed is occluded by a block in front, not sleeping through it'
    }
    return 'sleeping'
  }

  // Safety loop: never drown (auto float + swim to shore), flee lava,
  // auto-eat when hungry. Runs while spawned.
  startSafety () {
    if (this.safetyTimer) clearInterval(this.safetyTimer)
    this.safetyTimer = setInterval(() => {
      if (!this.spawned || !this.bot?.entity) return
      try {
        const bot = this.bot
        const pos = bot.entity.position
        const feet = bot.blockAt(pos)
        const head = bot.blockAt(pos.offset(0, 1.4, 0))
        const inWater = feet?.name === 'water' || head?.name === 'water'
        const inLava = feet?.name === 'lava' || head?.name === 'lava'
        this.inWater = Boolean(inWater)
        if (bot.health != null) {
          if (this.lastHealth != null && bot.health < this.lastHealth - 0.01) {
            this.lastDamageAt = Date.now()
          }
          this.lastHealth = bot.health
        }
        this.updateEntityHistory()
        if (this.pillarBusy && !inLava) return
        if (inLava) {
          this.holdKey('space', true); this.holdKey('w', true)
          return
        }
        if (inWater) {
          // Hold jump to stay afloat; swim toward nearest land / user.
          this.holdKey('space', true)
          if (!this.windowOpen) {
            const shore = this.findShore()
            const user = this.nearestEntity(null, { playersOnly: true })
            const goal = shore || (user ? user.entity.position : null)
            if (goal) {
              this.smoothLookAt({ x: goal.x, y: pos.y + 1.2, z: goal.z }).catch(() => {})
              this.holdKey('w', true)
              this.holdKey('ctrl', false)
            }
          }
          return
        }
        // Standing defence: a hostile attacking/closing on renren
        // or the bot pre-empts follow and work.
        if (!inWater && this.maybeAutoDefend()) return
        if (this.inWater === false && !this.follow && !this.combat) {
          // Just left water: release swim keys unless something else drives.
          // (follow/combat set their own controls each tick.)
        }
        // Auto-eat when very hungry and we have food.
        if (!this.eating && !this.combat && bot.food != null && bot.food <= 6 && !this.windowOpen) {
          const food = bot.inventory.items().find(i => /bread|apple|beef|porkchop|chicken|carrot|potato|melon|berries|stew|cooked|mutton|rabbit|cod|salmon|cookie|pie|kelp/.test(i.name))
          if (food) {
            this.eating = true
            this.doEat().catch(() => {}).finally(() => { this.eating = false })
          }
        }
      } catch {}
    }, 300)
  }

  findShore () {
    // Nearest solid block at/above water level with air above, within 12.
    const bot = this.bot
    const me = bot.entity.position
    let best = null; let bestD = Infinity
    for (let dx = -12; dx <= 12; dx += 2) {
      for (let dz = -12; dz <= 12; dz += 2) {
        for (let dy = -2; dy <= 2; dy++) {
          const p = me.offset(dx, dy, dz).floored()
          const b = bot.blockAt(p)
          const above = bot.blockAt(p.offset(0, 1, 0))
          if (b && b.boundingBox === 'block' && above && above.name === 'air') {
            const d = Math.hypot(dx, dz)
            if (d < bestD) { bestD = d; best = p.offset(0.5, 1, 0.5) }
          }
        }
      }
    }
    return best
  }

  // Cliff check: is there a dangerous drop right in front of us?
  cliffAhead () {
    try {
      const bot = this.bot
      const yaw = bot.entity.yaw
      const fx = -Math.sin(yaw); const fz = -Math.cos(yaw)
      const me = bot.entity.position
      for (const dist of [1, 1.8]) {
        const p = me.offset(fx * dist, 0, fz * dist).floored()
        let drop = 0
        for (let dy = -1; dy >= -8; dy--) {
          const b = bot.blockAt(p.offset(0, dy, 0))
          if (!b) break
          if (b.name === 'water') { drop = 0; break }
          if (b.boundingBox === 'block') { drop = -dy - 1; break }
          drop = -dy
        }
        if (drop > 3) return true
      }
      return false
    } catch { return false }
  }

  // Place a block at exact coordinates (building support).
  async placeBlockAt (itemName, tx, ty, tz) {
    const bot = this.bot
    const Vec3 = require('vec3')
    const target = new Vec3(Math.floor(tx), Math.floor(ty), Math.floor(tz))
    const existing = bot.blockAt(target)
    if (existing && existing.name === itemName) return `already ${itemName} at ${target.x},${target.y},${target.z}`
    if (existing && existing.name !== 'air' && existing.boundingBox === 'block') {
      return `blocked by ${existing.name} at ${target.x},${target.y},${target.z}`
    }
    const item = bot.inventory.items().find(i => i.name === itemName || i.name.includes(itemName))
    if (!item) return `no ${itemName} in inventory`
    if (bot.entity.position.distanceTo(target.offset(0.5, 0.5, 0.5)) > 4) {
      await this.doGoto(target.x + 0.5, target.y, target.z + 0.5, 2.6)
    }
    await this.selectItem(item, 'hand')
    await sleep(150)
    const faces = [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]
    for (const [dx, dy, dz] of faces) {
      const ref = bot.blockAt(target.offset(dx, dy, dz))
      if (!ref || ref.boundingBox !== 'block') continue
      const faceVec = new Vec3(-dx, -dy, -dz)
      try { if (!(await this.placeVisible(ref, faceVec))) continue } catch { continue }
      await sleep(250)
      const placed = bot.blockAt(target)
      if (placed && placed.name === item.name) return `placed ${item.name} at ${target.x},${target.y},${target.z}`
    }
    return `could not place ${itemName} at ${target.x},${target.y},${target.z} (no face / refused)`
  }

  // build wall|floor|pillar <item> <length> [height] -- in front of bot,
  // extending to the bot's right (wall/floor) or up (pillar).
  async doBuild (kind, itemName, length = 3, height = 1) {
    const bot = this.bot
    const len = Math.max(1, Math.min(16, Math.floor(length) || 3))
    const h = Math.max(1, Math.min(8, Math.floor(height) || 1))
    const wasFollowing = this.follow
    if (wasFollowing) this.stopFollow()
    let placed = 0; let total = 0
    try {
      const yaw = bot.entity.yaw
      const fx = Math.round(-Math.sin(yaw)); const fz = Math.round(-Math.cos(yaw))
      const rx = Math.round(Math.cos(yaw)); const rz = Math.round(-Math.sin(yaw))
      const base = bot.entity.position.floored().offset(fx * 2, 0, fz * 2)
      const cells = []
      if (kind === 'pillar') {
        for (let y = 0; y < len; y++) cells.push(base.offset(0, y, 0))
      } else if (kind === 'floor') {
        for (let i = 0; i < len; i++) for (let j = 0; j < h; j++) cells.push(base.offset(rx * i + fx * j, -1, rz * i + fz * j))
      } else { // wall
        for (let i = 0; i < len; i++) for (let y = 0; y < h; y++) cells.push(base.offset(rx * i, y, rz * i))
      }
      total = cells.length
      const gen = this.actionGen
      for (const c of cells) {
        if (!this.spawned || gen !== this.actionGen) break
        const r = await this.placeBlockAt(itemName, c.x, c.y, c.z)
        log('[java] build:', r)
        if (String(r).startsWith('placed') || String(r).startsWith('already')) placed++
        else if (String(r).startsWith('no ')) break
      }
      return `built ${kind} ${placed}/${total} ${itemName}`
    } finally {
      if (wasFollowing && this.spawned) this.startFollow()
    }
  }

  // Dig a 1x1 column beside us (never under our feet) down to stone,
  // then mine stone from its walls. Fallback when no stone is exposed.
  async digDownForStone (want) {
    const bot = this.bot
    let dug = 0
    const me = bot.entity.position.floored()
    for (const [ox, oz] of [[2, 0], [-2, 0], [0, 2], [0, -2], [2, 2], [-2, -2]]) {
      if (dug >= want) break
      const colX = me.x + ox; const colZ = me.z + oz
      // Stand next to the column.
      await this.doGoto(colX + 0.5, me.y, colZ + 0.5, 1.6)
      for (let depth = 1; depth <= 7 && dug < want && this.spawned; depth++) {
        const p = me.offset(ox, -depth, oz)
        const block = bot.blockAt(p)
        if (!block || block.name === 'air' || block.name === 'cave_air') break
        if (block.name === 'water' || block.name === 'lava' || block.name === 'bedrock') break
        if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 4.5) break
        const isStone = /^(stone|cobblestone|deepslate)$/.test(block.name)
        // Only dig the block the cursor is on; if the column is
        // occluded by a block in front, stop this column.
        let dugIt = false
        try { dugIt = await this.digVisible(block) } catch { break }
        if (!dugIt) break
        if (isStone) { dug++; await sleep(300); await this.pickupNearby(6) }
        await sleep(200)
      }
    }
    return dug
  }

  // Rate-limited Minecraft chat: never spam (spam got the user kicked),
  // but never silently overwrite an ack with a report either. Messages
  // are FIFO with a 1.6s gap; exact duplicates already queued/sent in
  // the last 4s are coalesced. Priority messages (ack/report) jump
  // ahead of greetings, while keeping their relative order.
  botChat (text, priority = false) {
    const t = String(text || '').slice(0, 100)
    if (!t) return
    const now = Date.now()
    if (t === this._lastBotChat && now - this._lastBotChatAt < 4000) return
    if (this._chatQueue.some(q => q.text === t)) return
    const entry = { text: t, priority: Boolean(priority), at: now }
    if (priority) {
      const firstNormal = this._chatQueue.findIndex(q => !q.priority)
      if (firstNormal === -1) this._chatQueue.push(entry)
      else this._chatQueue.splice(firstNormal, 0, entry)
    } else {
      this._chatQueue.push(entry)
    }
    // Bound the queue without dropping the newest ack/report.
    while (this._chatQueue.length > 8) {
      const drop = this._chatQueue.findIndex(q => !q.priority)
      this._chatQueue.splice(drop === -1 ? 0 : drop, 1)
    }
    this.pumpBotChat()
  }

  pumpBotChat () {
    if (this._chatTimer || !this._chatQueue.length) return
    if (!this.bot || !this.spawned) {
      // Keep ack/report until respawn/rejoin instead of losing them.
      this._chatTimer = setTimeout(() => { this._chatTimer = null; this.pumpBotChat() }, 1000)
      return
    }
    const wait = Math.max(0, 1600 - (Date.now() - this._lastBotChatAt))
    if (wait > 0) {
      this._chatTimer = setTimeout(() => { this._chatTimer = null; this.pumpBotChat() }, wait)
      return
    }
    const entry = this._chatQueue.shift()
    this._lastBotChat = entry.text
    this._lastBotChatAt = Date.now()
    try { this.bot.chat(entry.text) } catch {}
    if (this._chatQueue.length) {
      this._chatTimer = setTimeout(() => { this._chatTimer = null; this.pumpBotChat() }, 1600)
    }
  }

  // New instruction cancels whatever long action was running.
  cancelCurrent (why) {
    if (/^(stop command|new command: (stop|flee|quit|sleep)|new chat instruction: .*(止まって|とまって|やめて))/.test(String(why || ''))) {
      this.defenseSuppressedUntil = Date.now() + 12000
    }
    this.actionGen++
    this.stopCombat('cancel: ' + why)
    this.clearControls()
    log('[java] cancelled current action:', why, 'gen', this.actionGen)
    return this.actionGen
  }

  // In-game chat instructions from renmaru0318. Thinking/execution is
  // the point; the ack is only proof of receipt. Every message gets an
  // immediate ack, the newest job replaces older work, and a job that
  // arrives while busy/dead/connecting is kept in pendingInstruction
  // until the runner can actually start it.
  async handleChatInstruction (from, message) {
    const sender = String(from || '').replace(/^\./, '')
    if (sender !== 'renmaru0318') return
    const parsed = parseChatInstruction(message)
    const now = Date.now()
    if (this._lastChatInstr === message && now - (this._lastChatInstrAt || 0) < 800) return
    this._lastChatInstr = message; this._lastChatInstrAt = now
    log('[java] chat instruction:', message, '->', parsed.command || parsed.reply || 'unknown')
    if (parsed.reply) {
      this.botChat(parsed.reply, true)
      return
    }
    const job = {
      id: ++this.instructionSeq,
      message: String(message || ''),
      command: parsed.command,
      ack: parsed.ack || '了解！やるね！',
      report: Boolean(parsed.report),
      retries: 0,
      receivedAt: now
    }
    // Ack first, before cancelling/queueing, so receipt is visible
    // even if the previous task takes a moment to unwind.
    this.botChat(job.ack, true)
    this.pendingInstruction = job
    this.cancelCurrent('new chat instruction: ' + message)
    this.runInstructionQueue().catch(e => log('[java] instruction queue error', e.message))
  }

  async runInstructionQueue () {
    if (this.instructionRunner) return
    this.instructionRunner = true
    try {
      while (this.pendingInstruction) {
        if (this.defenseBusy || this.combat) {
          setTimeout(() => this.runInstructionQueue().catch(() => {}), 700)
          break
        }
        // Keep the job in pendingInstruction until a living body can
        // actually start it (death/respawn/rejoin/deploy gaps).
        if (!this.spawned || !this.bot?.entity || (this.bot.health != null && this.bot.health <= 0)) {
          setTimeout(() => this.runInstructionQueue().catch(() => {}), 2000)
          break
        }
        const job = this.pendingInstruction
        this.pendingInstruction = null
        this.activeInstruction = job
        let result
        try {
          result = await this.executeChatJob(job)
        } catch (e) {
          result = `error: ${e.message}`
        }
        log('[java] chat instruction result:', job.message, '->', result)
        const retryQueued = Boolean(this.pendingInstruction && this.pendingInstruction.id === job.id)
        const superseded = Boolean(this.pendingInstruction && this.pendingInstruction.id !== job.id)
        if (this.activeInstruction?.id === job.id) this.activeInstruction = null
        if (!superseded && !retryQueued && job.report) {
          this.botChat(describeInstructionResult(job, result), true)
        }
        if (!superseded && !retryQueued && this.spawned && !this.pendingInstruction &&
            !/^(stop|follow stop|quit|sleep|pvp start|combat start.*)$/.test(job.command)) {
          this.startFollow()
        }
      }
    } finally {
      this.instructionRunner = false
      if (this.pendingInstruction && this.spawned) {
        setTimeout(() => this.runInstructionQueue().catch(() => {}), 50)
      }
    }
  }

  async executeChatJob (job) {
    const parsed = job
    if (parsed.command === '__see__') return this.describeSurroundings()
    if (parsed.command === '__summary__') return this.summary()
    if (parsed.command === '__inventory__') {
      return this.inventoryList().map(i => `${i.name}x${i.count}`).join(' ') || '何も持ってないよ'
    }
    if (parsed.command === '__look_right__' || parsed.command === '__look_left__') {
      const dir = parsed.command === '__look_right__' ? -1 : 1
      await this.bot.look(this.bot.entity.yaw + dir * Math.PI / 2, this.bot.entity.pitch, false)
      return parsed.ack
    }
    if (parsed.command === '__rejoin__') {
      const target = this.target
      setTimeout(() => {
        this.disconnect('chat rejoin')
        setTimeout(() => { this.manualDisconnect = false; try { this.connect(target) } catch {} }, 3000)
      }, 500)
      return '入り直すね！'
    }
    return await this.handleCommand(parsed.command)
  }

  inventoryList () {
    if (!this.bot || !this.bot.inventory) return []
    return this.bot.inventory.items().map(i => ({ name: i.name, count: i.count, slot: i.slot }))
  }

  async doEquip (name) {
    const item = this.bot.inventory.items().find(i => i.name.toLowerCase().includes(name.toLowerCase()))
    if (!item) return `no item matching ${name}`
    await this.selectItem(item, 'hand')
    return `equipped ${item.name}`
  }

  async doEat () {
    const food = this.bot.inventory.items().find(i => /bread|apple|beef|porkchop|chicken|carrot|potato|melon|berries|stew|cooked|mutton|rabbit|cod|salmon|cookie|pie|kelp/.test(i.name))
    if (!food) return 'no food in inventory'
    await this.selectItem(food, 'hand')
    await this.holdRightClick(1800) // hold right click to eat
    return `ate ${food.name}`
  }

  // Returns a string, or a Promise<string> for async actions. The HTTP
  // layer awaits either.
  handleCommand (raw) {
    // After an instruction from renren (app chat or Minecraft chat,
    // both funnel through here) completes, come back and follow him.
    // Exceptions are instructions whose whole point is to stay/stop,
    // or ongoing states (combat/move/swim/flee/guard/sleep) that own
    // the keys until they finish -- combat resumes follow on ending.
    const line = String(raw || '').trim()
    // One main task at a time: a new movement/work command cancels
    // the old one before starting (chat acks/status do not).
    if (!/^(status|entities.*|inventory|see|look around|chat .*|dragon.*)$/.test(line)) {
      this.cancelCurrent('new command: ' + line)
    }
    const gen = this.actionGen
    const noFollow = /^(stop|follow stop|quit|sleep|guard on|defense on|combat start.*|pvp start|move .*|swim.*|flee.*|sneak on|key .*|status|entities.*|inventory|see|look around|dragon.*)$/.test(line)
    const done = (v) => {
      // A superseded task finishing late must not overwrite the new
      // instruction's state or restart follow over it.
      if (gen !== this.actionGen) return v
      this.lastAction = String(v).slice(0, 200)
      if (!noFollow && this.spawned && !this.windowOpen && !this.pendingInstruction) this.startFollow()
      return v
    }
    try {
      const r = this._handleCommand(raw)
      if (r && typeof r.then === 'function') {
        return r.then(done).catch(e => `error: ${e.message}`)
      }
      return done(r)
    } catch (e) { return `error: ${e.message}` }
  }

  _handleCommand (raw) {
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
      this.cancelCurrent('stop command')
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
    if (line === 'sneak on') { this.holdKey('shift', true); return 'shift key held (sneak)' }
    if (line === 'sneak off') { this.holdKey('shift', false); return 'shift key released' }
    if (line === 'sprint on') { this.holdKey('ctrl', true); return 'ctrl key held (sprint)' }
    if (line === 'sprint off') { this.holdKey('ctrl', false); return 'ctrl key released' }
    if (line === 'swing') { this.bot.swingArm(); return 'swung' }
    if (line === 'use') { this.holdRightClick(400).catch(() => {}); return 'right click: used held item' }
    if (line === 'come') { const t = this.nearestEntity(null, { playersOnly: true }); return t ? this.doGoto(t.entity.position.x, t.entity.position.y, t.entity.position.z, 2) : 'no player known' }
    if (line === 'attack') return this.doAttack(null)
    const attackFilter = line.match(/^attack (\S+)$/)
    if (attackFilter) return this.doAttack(attackFilter[1])
    if (line === 'entities') return JSON.stringify(this.entityList())
    const entitiesFilter = line.match(/^entities (\S+)$/)
    if (entitiesFilter) return JSON.stringify(this.entityList(entitiesFilter[1]))
    if (line === 'combat stop') {
      this.defenseSuppressedUntil = Date.now() + 15000
      this.stopCombat('command'); this.clearControls(); return 'combat stopped'
    }
    if (line === 'pvp start') return this.startPvP()
    if (line === 'pvp stop') {
      this.defenseSuppressedUntil = Date.now() + 15000
      this.stopCombat('stop'); this.clearControls(); return 'pvp stopped'
    }
    if (line === 'pvp status') {
      return this.combat?.pvp ? `pvp=on target=${this.combat.targetName} attacks=${this.combat.attacks}` : 'pvp=off'
    }
    if (line === 'defense on') {
      this.defenseEnabled = true
      this.defenseSuppressedUntil = 0
      const started = this.maybeAutoDefend()
      return started ? 'defense on: engaging threat now' : 'defense on: will defeat hostiles attacking renren or the bot'
    }
    if (line === 'defense off') {
      this.defenseEnabled = false
      if (this.combat?.auto) this.stopCombat('command')
      return 'defense off'
    }
    if (line === 'defense status') {
      const t = this.findDefenseThreat()
      return `defense=${this.defenseEnabled} busy=${this.defenseBusy} threat=${t ? t.name : 'none'}`
    }
    const combatStart = line.match(/^combat start(?: (\S+))?(?: ([0-9.]+))?$/)
    if (combatStart) return this.startCombat(combatStart[1] || null, Number(combatStart[2] || 0))
    const flee = line.match(/^flee(?: ([0-9.]+))?$/)
    if (flee) return this.doFlee(Number(flee[1] || 3))
    if (line === 'dragon' || line === 'dragon status') return JSON.stringify(this.dragonStatus())
    if (line === 'dig') return this.doDig()
    const chop = line.match(/^(?:chop|tree)(?: tree)?(?: ([0-9]+))?$/)
    if (chop) return this.doChop(chop[1] ? Number(chop[1]) : 3)
    const gather = line.match(/^gather (iron|coal|copper|gold|redstone|lapis|diamond|emerald|wood|log|stone|cobble|cobblestone|food)(?: ([0-9]+))?$/)
    if (gather) return this.doGather(gather[1], gather[2] ? Number(gather[2]) : undefined)
    const mineOre = line.match(/^mine (iron|coal|copper|gold|redstone|lapis|diamond|emerald)(?: ([0-9]+))?$/)
    if (mineOre) return this.doGather(mineOre[1], mineOre[2] ? Number(mineOre[2]) : undefined)
    const mine = line.match(/^(?:mine|digstone)(?: stone)?(?: ([0-9]+))?$/)
    if (mine) return this.doMine(mine[1] ? Number(mine[1]) : 3)
    if (line === 'place') return this.doPlace()
    const pillar = line.match(/^(?:pillar|climb)(?: ([0-9]+))?$/)
    if (pillar) return this.pillarUp(pillar[1] ? Number(pillar[1]) : 1)
    const goto = line.match(/^goto (-?[0-9.]+) (-?[0-9.]+) (-?[0-9.]+)$/)
    if (goto) return this.doGoto(Number(goto[1]), Number(goto[2]), Number(goto[3]))
    if (line === 'scout scan') return JSON.stringify(this.scanScoutArea(this.bot.entity.position))
    const scout = line.match(/^scout (?:village-lava|village|lava)(?: ([0-9.]+))?(?: ([0-9.]+))?$/)
    if (scout) return this.doScoutVillageLava(
      scout[1] ? Number(scout[1]) : 9,
      scout[2] ? Number(scout[2]) : 288)
    if (line === 'inventory') return JSON.stringify(this.inventoryList())
    const equip = line.match(/^equip (\S+)$/)
    if (equip) return this.doEquip(equip[1])
    if (line === 'eat') return this.doEat()
    const craft = line.match(/^craft (\S+)$/)
    if (craft) return this.doCraft(craft[1])
    if (line === 'pickup') return this.pickupNearby(32, { includeRecent: true }).then(n => `picked up ${n} item(s)`)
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
    const placeAt = line.match(/^placeat (\S+) (-?[0-9]+) (-?[0-9]+) (-?[0-9]+)$/)
    if (placeAt) return this.placeBlockAt(placeAt[1], Number(placeAt[2]), Number(placeAt[3]), Number(placeAt[4]))
    const build = line.match(/^build (wall|floor|pillar) (\S+)(?: ([0-9]+))?(?: ([0-9]+))?$/)
    if (build) return this.doBuild(build[1], build[2], Number(build[3] || 3), Number(build[4] || 1))
    if (line === 'see' || line === 'look around') {
      return JSON.stringify(this.perceive())
    }
    const lookAt = line.match(/^lookat (log|tree|stone|mob|hostile|monster|player)$/)
    if (lookAt) return this.lookAtNearby(lookAt[1])
    const keyCmd = line.match(/^key (w|a|s|d|space|shift|ctrl|q|f)(?: ([0-9]+))?$/)
    if (keyCmd) return this.tapKey(keyCmd[1], keyCmd[2] ? Number(keyCmd[2]) : 250)
    if (line === 'click left' || line === 'leftclick') return this.leftClick()
    if (line === 'click right' || line === 'rightclick') return this.rightClick()
    if (line === 'click middle' || line === 'middleclick') return this.middleClick()
    if (line === 'status') return JSON.stringify(this.status())
    if (line === 'quit') { setTimeout(() => this.disconnect('quit command'), 100); return 'quitting (disconnect)' }
    return 'unknown command (jump | chat <text> | move forward/back/left/right [sec] | stop | follow start/stop | look player | look <yaw> <pitch> | sneak on/off | sprint on/off | swing | attack [filter] | entities [filter] | combat start [filter] [lowHealth] | combat stop | flee [sec] | dragon | dig | place | chop [n]/tree [n] | mine [stone] [n] | mine iron/coal/... [n] | gather <resource> [n] | scout village-lava [minutes] [radius] | goto <x> <y> <z> | inventory | equip <name> | eat | craft <name> | placeitem <name> | status | quit)'
  }

  // Direct perception from block/entity data (no image rendering):
  // what is at the cursor, nearby entities, and nearest log/stone.
  // Computed on demand only, so it adds no background load.
  perceive () {
    const bot = this.bot
    if (!this.spawned || !bot?.entity) return { spawned: false }
    const cursor = (() => { try { return bot.blockAtCursor(6) } catch { return null } })()
    const nearestBlock = (match) => {
      const ids = []
      for (const [name, b] of Object.entries(bot.registry?.blocksByName || {})) {
        if (match(name)) ids.push(b.id)
      }
      if (!ids.length) return null
      const found = bot.findBlock({ matching: ids, maxDistance: 32 })
      if (!found) return null
      return {
        name: found.name,
        position: { x: found.position.x, y: found.position.y, z: found.position.z },
        distance: round1(bot.entity.position.distanceTo(found.position))
      }
    }
    const player = this.nearestEntity(null, { playersOnly: true })
    const hostile = this.nearestEntity(null, { hostileOnly: true })
    return {
      position: roundPos(bot.entity.position),
      cursorBlock: cursor ? { name: cursor.name, position: { x: cursor.position.x, y: cursor.position.y, z: cursor.position.z } } : null,
      entities: this.entityList().slice(0, 10),
      nearbyItems: this.nearbyItems(10),
      nearestPlayer: player ? { username: player.entity.username, distance: round1(player.distance) } : null,
      nearestHostile: hostile ? { name: hostile.entity.name, distance: round1(hostile.distance) } : null,
      nearestLog: nearestBlock(n => n.endsWith('_log') || n.endsWith('_stem')),
      nearestStone: nearestBlock(n => n === 'stone' || n === 'cobblestone' || n === 'deepslate')
    }
  }

  describeSurroundings () {
    const m = this.perceive()
    if (!m.spawned && !m.position) return 'まだワールドに入ってないよ'
    const parts = []
    if (m.cursorBlock) parts.push(`目の前は${m.cursorBlock.name}`)
    if (m.nearestPlayer) parts.push(`${m.nearestPlayer.username}が${m.nearestPlayer.distance}m`)
    if (m.nearestHostile) parts.push(`${m.nearestHostile.name}が${m.nearestHostile.distance}m`)
    const nearestItem = (m.nearbyItems || []).find(i => i.name)
    if (nearestItem) parts.push(`${nearestItem.name}×${nearestItem.count}が${nearestItem.distance}m`)
    if (m.nearestLog) parts.push(`木が${m.nearestLog.distance}m`)
    if (m.nearestStone) parts.push(`石が${m.nearestStone.distance}m`)
    return parts.length ? parts.join('、') + 'だよ！' : '近くには何もないみたいだよ'
  }

  // Turn toward the nearest thing of a kind, from block/entity data.
  async lookAtNearby (kind) {
    const m = this.perceive()
    if (kind === 'log' || kind === 'tree' || kind === 'stone') {
      const target = kind === 'stone' ? m.nearestStone : m.nearestLog
      if (!target) return `no ${kind} found nearby`
      await this.aimAt({ x: target.position.x + 0.5, y: target.position.y + 0.5, z: target.position.z + 0.5 })
      return `looking at ${target.name} at ${target.distance}m`
    }
    const t = kind === 'player'
      ? this.nearestEntity(null, { playersOnly: true })
      : this.nearestEntity(null, { hostileOnly: true })
    if (!t) return `no ${kind} found nearby`
    await this.lookAtEntity(t.entity, true)
    return `looking at ${t.entity.username || t.entity.name} at ${round1(t.distance)}m`
  }

  summary () {
    const bot = this.bot
    if (!this.spawned || !bot?.entity) return `phase=${this.phase}`
    const user = this.nearestEntity(null, { playersOnly: true })
    const hostile = this.nearestEntity(null, { hostileOnly: true, maxDistance: 5 })
    const pos = roundPos(bot.entity.position)
    return `at ${pos.x},${pos.y},${pos.z} hp=${bot.health != null ? Math.round(bot.health * 10) / 10 : '?'} food=${bot.food ?? '?'} ` +
      `held=${bot.heldItem?.name || 'none'} follow=${this.follow} water=${this.inWater} ` +
      `user=${user ? user.entity.username + ' ' + round1(user.distance) + 'm' : 'none'} ` +
      `hostile5m=${hostile ? hostile.entity.name + ' ' + round1(hostile.distance) + 'm' : 'none'}`
  }

  status () {
    const bot = this.bot
    const entities = this.entityList()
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
      windowOpen: this.windowOpen,
      heldItem: bot?.heldItem ? bot.heldItem.name : null,
      combat: this.combat ? {
        filter: this.combat.filter, attacks: this.combat.attacks,
        target: this.combat.targetName || null, auto: Boolean(this.combat.auto), pvp: Boolean(this.combat.pvp)
      } : null,
      defense: {
        enabled: this.defenseEnabled, busy: this.defenseBusy,
        returning: Boolean(this.defenseReturning),
        suppressed: Date.now() < (this.defenseSuppressedUntil || 0)
      },
      lastCombatResult: this.lastCombatResult,
      entities: entities.slice(0, 20),
      nearbyItems: this.nearbyItems(20, entities),
      players: bot ? Object.keys(bot.players || {}) : [],
      inventory: this.inventoryList().slice(0, 40),
      lastChatEcho: this.lastChatEcho,
      lastChatFrom: this.lastChatFrom,
      chatHistory: this.chatHistory,
      systemMessages: this.systemMessages,
      lastDeathAt: this.lastDeathAt,
      inWater: this.inWater,
      oxygen: bot?.oxygenLevel ?? null,
      onGround: bot?.entity?.onGround ?? null,
      velocity: bot?.entity?.velocity ? roundPos(bot.entity.velocity) : null,
      lastKnockback: this.lastKnockback,
      reconnects: this.reconnects,
      lastAction: this.lastAction,
      activeInstruction: this.activeInstruction ? {
        id: this.activeInstruction.id, message: this.activeInstruction.message,
        command: this.activeInstruction.command, retries: this.activeInstruction.retries
      } : null,
      pendingInstruction: this.pendingInstruction ? {
        id: this.pendingInstruction.id, message: this.pendingInstruction.message,
        command: this.pendingInstruction.command, retries: this.pendingInstruction.retries
      } : null,
      queuedBotChat: this._chatQueue.map(q => q.text),
      lookStats: this.lookStats,
      scout: this.scout,
      summary: this.summary(),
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

// Normalize Japanese spelling variation before intent matching:
// full/half width, katakana->hiragana, punctuation/spaces, long-vowel
// marks, and common kanji readings. Both the message and every
// keyword pass through this, so 石の剣作って / いしのけんつくって /
// イシノケンツクッテ all become the same intent.
function normalizeJapanese (raw) {
  let t = String(raw || '').normalize('NFKC').toLowerCase()
  t = t.replace(/[\u30a1-\u30f6]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
  const readings = [
    ['作業台', 'さぎょうだい'], ['持ち物', 'もちもの'], ['食べ物', 'たべもの'],
    ['溶岩湖', 'ようがんこ'], ['溶岩', 'ようがん'], ['洞窟', 'どうくつ'],
    ['石炭', 'せきたん'], ['丸石', 'まるいし'], ['木材', 'もくざい'],
    ['食料', 'しょくりょう'], ['座標', 'ざひょう'], ['体力', 'たいりょく'],
    ['景色', 'けしき'], ['攻撃', 'こうげき'], ['採掘', 'さいくつ'],
    ['伐採', 'ばっさい'], ['再接続', 'さいせつぞく'], ['無視', 'むし'],
    ['作成', 'さくせい'], ['前進', 'ぜんしん'], ['解除', 'かいじょ'],
    ['何', 'なに'], ['木', 'き'], ['石', 'いし'], ['鉄', 'てつ'],
    ['銅', 'どう'], ['金', 'きん'], ['剣', 'けん'], ['斧', 'おの'],
    ['村', 'むら'], ['棒', 'ぼう'], ['肉', 'にく'], ['作', 'つく'],
    ['掘', 'ほ'], ['集', 'あつ'], ['探', 'さが'], ['見', 'み'],
    ['向', 'む'], ['倒', 'たお'], ['戦', 'たたか'], ['止', 'と'],
    ['待', 'ま'], ['来', 'き'], ['行', 'い'], ['食', 'た'],
    ['寝', 'ね'], ['泳', 'およ'], ['逃', 'に'], ['置', 'お'],
    ['使', 'つか'], ['拾', 'ひろ'], ['落', 'お'], ['振', 'ふ'],
    ['跳', 'と'], ['上', 'うえ'], ['下', 'した'], ['右', 'みぎ'],
    ['左', 'ひだり'], ['後', 'うしろ'], ['前', 'まえ'], ['立', 'た'],
    ['俺', 'おれ'], ['欲', 'ほ'], ['取', 'と'], ['持', 'も']
  ]
  for (const [kanji, kana] of readings) t = t.split(kanji).join(kana)
  t = t.replace(/を/g, '')
  t = t.replace(/[ー〜~・･\s　、。！？!?.,:：;；「」『』()（）[\]【】]/g, '')
  t = t.replace(/ください|お願いします|おねがいします|お願い|おねがい|ちょうだい/g, 'ちょうだい')
  t = t.replace(/してほしい|して欲しい/g, 'して')
  return t
}

const CRAFT_ITEMS = [
  ['stone_sword', '石の剣', ['いしのけん', 'いしけん', 'stone_sword', 'stonesword']],
  ['wooden_sword', '木の剣', ['きのけん', 'もくけん', 'wooden_sword']],
  ['iron_sword', '鉄の剣', ['てつのけん', 'てつけん', 'iron_sword']],
  ['stone_pickaxe', '石のツルハシ', ['いしのつるはし', 'いしつるはし', 'stone_pickaxe']],
  ['wooden_pickaxe', '木のツルハシ', ['きのつるはし', 'もくつるはし', 'wooden_pickaxe']],
  ['iron_pickaxe', '鉄のツルハシ', ['てつのつるはし', 'てつつるはし', 'iron_pickaxe']],
  ['stone_axe', '石の斧', ['いしのおの', 'いしおの', 'stone_axe']],
  ['wooden_axe', '木の斧', ['きのおの', 'もくおの', 'wooden_axe']],
  ['crafting_table', '作業台', ['さぎょうだい', 'crafting_table', 'craftingtable']],
  ['stick', '棒', ['ぼう', 'stick']],
  ['torch', '松明', ['たいまつ', 'torch']],
  ['chest', 'チェスト', ['ちぇすと', 'chest']],
  ['furnace', 'かまど', ['かまど', 'furnace']],
  ['shield', '盾', ['たて', 'shield']],
  ['bow', '弓', ['ゆみ', 'bow']],
  ['sword', '剣', ['けん', 'sword']],
  ['pickaxe', 'ツルハシ', ['つるはし', 'pickaxe']],
  ['axe', '斧', ['おの', 'axe']]
]

function describeInstructionResult (job, result) {
  const r = String(result || '')
  const crafted = r.match(/crafted ([a-z_]+) x([0-9]+)/)
  if (crafted) {
    const found = CRAFT_ITEMS.find(([key]) => key === crafted[1])
    return `${found ? found[1] : crafted[1]}できたよ！手に持ってるよ✨`
  }
  if (/interrupted/.test(r)) return '新しい指示に切り替えたよ！'
  if (/not enough materials/.test(r)) return `材料が足りなくて作れなかったよ… ${r}`
  if (/manual craft failed|craft failed/.test(r)) return `作るのに失敗したよ… ${r}`
  if (/no hostile mob within 5m/.test(r)) return '近くにモンスターはいないよ！'
  if (/dropped everything/.test(r)) return '持ち物を全部落としたよ！'
  if (/^dropped /.test(r)) return '落としたよ！'
  if (/nothing to drop|nothing in hand/.test(r)) return '落とすものがなかったよ！'
  return r.slice(0, 100)
}

// Parse a Japanese in-game chat instruction into a bot command / reply.
function parseChatInstruction (raw) {
  const t = String(raw || '').trim()
  if (!t) return null
  // Arithmetic: 1+1は？ / 3×4 / (2+3)*4 etc.
  const calc = t.replace(/[？?。\s]/g, '').replace(/は$/, '').replace(/×/g, '*').replace(/÷/g, '/').replace(/＋/g, '+').replace(/－/g, '-')
  if (/^[0-9+\-*/.()]+$/.test(calc) && /[+\-*/]/.test(calc) && /[0-9]/.test(calc)) {
    try {
      const v = Function('"use strict"; return (' + calc + ')')()
      if (typeof v === 'number' && Number.isFinite(v)) {
        return { reply: `${calc.replace(/\*/g, '×').replace(/\//g, '÷')} = ${Math.round(v * 1000) / 1000} だよ！` }
      }
    } catch {}
  }
  const n = normalizeJapanese(t)
  const num = (t.match(/([0-9]+)\s*個/) || n.match(/([0-9]+)こ/) || [])[1]
  const has = (...words) => words.some(w => n.includes(normalizeJapanese(w)))
  if (has('こんにちは', 'やっほー', 'おはよう', 'こんばんは')) return { reply: 'こんにちは！Museだよ✨' }
  if (has('何ができる', 'なにができる', 'ヘルプ', 'help')) return { reply: 'ジャンプして/ついてきて/洞窟行って鉄掘ってきて/村か溶岩湖探してきて/食料探してきて/倒して/止まって とか言ってね！' }
  if (has('何が見える', 'なにが見える', '見えるもの', '景色', 'けしき')) return { command: '__see__', ack: '周りを見るね！', report: true }
  if (has('木を見て', '木みて', '木の方見て')) return { command: 'lookat log', ack: '木を見るね！', report: true }
  if (has('モンスター見て', 'モブ見て')) return { command: 'lookat mob', ack: 'モンスターを見るね！', report: true }
  if (has('どこにいる', 'どこいる', '体力', 'たいりょく', '元気')) return { command: '__summary__', ack: '状態を見るね！', report: true }
  if ((has('持ち物', 'もちもの', '全部', 'ぜんぶ', 'アイテム') && has('落として', 'おとして', 'ドロップ', '捨てて', 'すてて')) ||
      has('全部落として', 'ぜんぶおとして')) {
    return { command: 'drop all', ack: '持ち物を全部落とすね！', report: true }
  }
  if (has('何持って', 'なにもって', 'アイテム見せ', '持ち物')) return { command: '__inventory__', ack: '持ち物を見るね！', report: true }
  if (has('スニークやめて', 'スニークカイジョ', 'スニーク解除', 'しゃがむのやめて', '立って', 'たって')) return { command: 'sneak off', ack: '立ったよ！' }
  if (has('上見て', 'うえみて', '上向いて', 'うえむいて')) return { command: 'look 0 60', ack: '上見たよ！' }
  if (has('下見て', 'したみて', '下向いて', 'したむいて')) return { command: 'look 0 -60', ack: '下見たよ！' }
  if (has('右向いて', 'みぎむいて', '右見て', 'みぎみて')) return { command: '__look_right__', ack: '右向いたよ！' }
  if (has('左向いて', 'ひだりむいて', '左見て', 'ひだりみて')) return { command: '__look_left__', ack: '左向いたよ！' }
  if (has('むししないで', '無視しないで')) return { reply: 'むししてないよ！聞いてるよ😊' }
  if (has('pvpやめて', 'pvp止めて', 'pvpとめて', 'なぐるのやめて', '殴るのやめて')) return { command: 'pvp stop', ack: 'PvP止めるね！' }
  if (has('pvpしよ', 'pvpしよう', 'pvp開始', 'pvpかいし', 'なぐるの開始', '殴るの開始', 'なぐっておれのこと', '殴って俺のこと', 'おれのことなぐって', '俺のこと殴って', 'はやくなぐって', '早く殴って')) {
    return { command: 'pvp start', ack: 'PvP開始！いくよ！⚔️', report: true }
  }
  if (has('止まって', 'とまって', 'やめて', 'ストップ', '待って', 'まって')) return { command: 'stop', ack: '止まるね！' }
  // Village / lava-lake scouting (before gathering: it also says 探して).
  if ((has('村', 'むら') || has('溶岩湖', 'ようがんこ', '溶岩', 'ようがん')) &&
      has('探して', 'さがして', '見つけて', 'みつけて', '座標', 'ざひょう')) {
    return {
      command: 'scout village-lava',
      ack: '村か溶岩湖を探しに行きます。見つけたら座標をお知らせしますね。',
      report: true
    }
  }
  // Crafting intent, inferred from item + any make/want wording (or a
  // bare item name). This must run before gathering: 「鉄の剣ほしい」
  // is a sword request, not an iron-mining errand.
  const craftVerb = has('つくって', 'つくれ', 'つくる', '作成', 'クラフト', 'ほしい', 'ちょうだい', 'やっといて', '作って')
  for (const [key, label, words] of CRAFT_ITEMS) {
    if (!has(...words)) continue
    const bareItem = words.some(w => n === normalizeJapanese(w))
    if (craftVerb || bareItem) {
      return {
        command: `craft ${key}`,
        ack: `${label}作るね！材料から集めるよ🛠️`,
        report: true
      }
    }
  }
  // Gathering errands (before follow/generic dig: 「鉄掘って来て」
  // contains 来て and 掘って, but it is an errand, not follow/dig).
  const gatherVerb = has('掘って', 'ほって', '掘り', 'ほり', '採掘', '集めて', 'あつめて',
    '取ってき', 'とってき', '持ってき', 'もってき', '探してき', 'さがしてき',
    '洞窟', 'どうくつ', '欲しい', 'ほしい', 'ください', 'ちょうだい')
  if (gatherVerb) {
    const oreMap = [
      ['iron', '鉄', ['鉄', 'てつ']],
      ['coal', '石炭', ['石炭', 'せきたん']],
      ['copper', '銅', ['銅', 'どう']],
      ['gold', '金', ['金鉱石', '金掘', '金ほ', '金集', '金持', '金欲', '金ちょうだい']],
      ['redstone', 'レッドストーン', ['レッドストーン', '赤石']],
      ['lapis', 'ラピスラズリ', ['ラピス']],
      ['diamond', 'ダイヤ', ['ダイヤ']],
      ['emerald', 'エメラルド', ['エメラルド']]
    ]
    for (const [key, label, words] of oreMap) {
      if (has(...words)) {
        return { command: `gather ${key}${num ? ' ' + num : ''}`, ack: `${label}を探して掘ってくるね！`, report: true }
      }
    }
    if (has('食料', 'しょくりょう', '食べ物', 'たべもの', 'ごはん', '肉', 'にく')) {
      return { command: `gather food${num ? ' ' + num : ''}`, ack: '食料を探してくるね！', report: true }
    }
    if (has('木材', 'もくざい', 'きあつめて', 'きもってき', 'きをあつめて', 'きをもってき')) {
      return { command: `gather wood${num ? ' ' + num : ''}`, ack: '木を集めてくるね！', report: true }
    }
    if (has('丸石', 'まるいし') || (has('石') && has('集めて', 'あつめて', '持ってき', 'もってき'))) {
      return { command: `gather stone${num ? ' ' + num : ''}`, ack: '石を集めてくるね！', report: true }
    }
  }
  if (has('足元にブロック置いて', 'あしもとにぶろっくおいて', '下向いたまま', 'したむいたまま', 'ジャンプしながら置いて', '登って', 'のぼって')) {
    return { command: `pillar ${num || 3}`, ack: '下を向いてジャンプしながら足元にブロックを置いて登るね！', report: true }
  }
  if (has('ジャンプ', '跳んで', 'とんで')) return { command: 'jump', ack: 'ジャンプ！' }
  if (has('ついてきて', 'ついてこい', 'こっちきて', 'こっち来て', '来て')) return { command: 'follow start', ack: 'ついて行くね！' }
  if (has('こっち向いて', 'こっちむいて', 'こっち見て', 'こっちみて', '俺見て', 'おれみて')) return { command: 'look player', ack: 'こっち向いたよ！' }
  if (has('木掘って', '木を掘って', '木ほって', '木をほって', '伐採') || /き[0-9]+こほって/.test(n)) return { command: `chop ${num || 3}`, ack: '木を掘るね！', report: true }
  if (has('石掘って', '石を掘って', '石ほって', '石をほって', '採掘') || /いし[0-9]+こほって/.test(n)) return { command: `mine stone ${num || 3}`, ack: '石を掘るね！', report: true }
  if (has('襲うもの', 'おそうもの', '襲われたら', 'おそわれたら', '守って', 'まもって') &&
      has('倒して', 'たおして', '守って', 'まもって')) {
    return { command: 'defense on', ack: '了解！襲ってくる敵は倒して守るね！', report: true }
  }
  if (has('倒して', 'たおして', 'モンスター', '戦って', 'たたかって', '攻撃')) return { command: 'combat start', ack: '倒しに行くね！', report: true }
  if (has('作業台作って', '作業台つくって')) return { command: 'craft crafting_table', ack: '作業台作るね！', report: true }
  if (has('作業台置いて', '作業台おいて')) return { command: 'placeitem crafting_table', ack: '作業台置くね！', report: true }
  if (has('ツルハシ作って', 'つるはし作って')) return { command: 'craft wooden_pickaxe', ack: 'ツルハシ作るね！', report: true }
  if (has('棒作って', '棒つくって')) return { command: 'craft stick', ack: '棒作るね！', report: true }
  if (has('落として', 'おとして', 'ドロップ')) return { command: 'drop', ack: '落とすね！' }
  if (has('拾って', 'ひろって')) return { command: 'pickup', ack: '拾うね！', report: true }
  if (has('食べて', 'たべて')) return { command: 'eat', ack: '食べるね！', report: true }
  if (has('泳いで', 'およいで')) return { command: 'swim 5', ack: '泳ぐね！' }
  if (has('寝て', 'ねて')) return { command: 'sleep', ack: '寝るね！', report: true }
  if (has('ドア')) return { command: 'door', ack: 'ドア使うね！', report: true }
  if (has('しゃがんで', 'スニーク')) return { command: 'sneak on', ack: 'しゃがんだよ！' }
  if (has('振って', 'ふって', 'パンチ')) return { command: 'swing', ack: 'えい！' }
  if (has('前進', 'ぜんしん', '前に行って', 'まえにいって')) return { command: 'move forward 2', ack: '前進！' }
  if (has('後ろに行って', 'うしろにいって', '下がって', 'さがって')) return { command: 'move back 2', ack: '下がるね！' }
  if (has('右に行って', 'みぎにいって')) return { command: 'move right 2', ack: '右に行くね！' }
  if (has('左に行って', 'ひだりにいって')) return { command: 'move left 2', ack: '左に行くね！' }
  if (has('掘って', 'ほって')) return { command: 'dig', ack: '掘るね！', report: true }
  if (has('置いて', 'おいて')) return { command: 'place', ack: '置くね！', report: true }
  if (has('使って', 'つかって')) return { command: 'use', ack: '使うね！' }
  if (has('アイテムちょうだい', 'ちょうだい')) return { command: 'drop', ack: 'はい、どうぞ！' }
  if (has('逃げて', 'にげて')) return { command: 'flee 3', ack: '逃げるね！' }
  if (has('抜けて入って', 'ぬけてはいって', '入り直して', 'はいりなおして', '再接続')) return { command: '__rejoin__', ack: '入り直すね！' }
  return { reply: '聞こえてるよ！その言い方はまだ動きに結び付けられないけど、作る・掘る・ついてきて、みたいに言ってくれたらやるね😊' }
}

function faceVector (face) {
  const { Vec3 } = require('vec3')
  // prismarine raycast face: 0 bottom,1 top,2 north,3 south,4 west,5 east
  return [new Vec3(0, -1, 0), new Vec3(0, 1, 0), new Vec3(0, 0, -1),
    new Vec3(0, 0, 1), new Vec3(-1, 0, 0), new Vec3(1, 0, 0)][face] || null
}
function round1 (n) { return Math.round(n * 10) / 10 }
function roundPos (p) { return { x: round1(p.x), y: round1(p.y), z: round1(p.z) } }
function sleep (ms) { return new Promise(r => setTimeout(r, ms)) }

module.exports = {
  JavaBot, probeJava, parseChatInstruction, normalizeJapanese, describeInstructionResult, ORES,
  scoutDirection, clusterSurfaceLava, evaluateVillageEvidence, findWalkPath,
  lookTurnPlan, easeOutCubic, droppedItemInfo,
  pillarItemRank, choosePillarItem, shouldPillar,
  defenseThreatScore, selectDefenseThreat, isHostile, isPvPTarget
}
