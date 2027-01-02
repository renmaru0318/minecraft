'use strict'
// Vision: render what the bot sees as an image, ~10fps.
//
// The bot has no real eyes / GPU, so each frame is a small voxel
// raycast (DDA) over the block data mineflayer already receives,
// coloured by block type with face shading + distance fog, with
// entities projected on top. Rendered at low resolution and upscaled
// nearest-neighbour so it reads as chunky Minecraft pixels and stays
// cheap enough for Render free tier. Only the latest frame is kept
// in memory (overwritten every frame, never accumulated / saved).
//
// Perception comes from the same rays: which blocks were actually
// hit (visible), what is at the crosshair, and which entities are in
// the field of view and not occluded -- so "look at the tree and chop
// it" can be decided from what is seen, combined with entity data.

const zlib = require('zlib')

const HOSTILE = new Set([
  'zombie', 'zombie_villager', 'husk', 'drowned', 'skeleton', 'stray',
  'bogged', 'wither_skeleton', 'creeper', 'spider', 'cave_spider',
  'enderman', 'endermite', 'silverfish', 'slime', 'magma_cube', 'witch',
  'pillager', 'vindicator', 'evoker', 'vex', 'ravager', 'illusioner',
  'phantom', 'guardian', 'elder_guardian', 'shulker', 'blaze',
  'ghast', 'piglin_brute', 'hoglin', 'zoglin', 'warden', 'breeze',
  'creaking', 'ender_dragon', 'wither'
])

// Approximate Minecraft colours by block name (first match wins).
const COLOR_RULES = [
  [/grass_block|grass$/, [106, 176, 64]],
  [/dirt|coarse|rooted|podzol|mycelium|mud/, [134, 96, 67]],
  [/sand|gravel/, [219, 207, 163]],
  [/stone|cobble|andesite|diorite|granite|deepslate|tuff|bedrock|obsidian/, [128, 128, 128]],
  [/_log$|_stem$|_wood$|bark/, [104, 82, 50]],
  [/leaves|vine|moss|azalea/, [56, 118, 38]],
  [/planks|_door|fence|crafting_table|chest|barrel|bookshelf/, [168, 136, 82]],
  [/water|ice|snow/, [52, 95, 218]],
  [/lava|magma|fire/, [230, 90, 20]],
  [/coal_ore|iron_ore|gold_ore|diamond_ore|emerald_ore|redstone_ore|lapis_ore|copper_ore/, [110, 110, 110]],
  [/torch|lantern|glowstone|sea_lantern|shroomlight/, [255, 200, 80]],
  [/glass/, [190, 225, 235]],
  [/wool|carpet/, [220, 220, 220]],
  [/netherrack|nether|crimson|warped|soul/, [120, 50, 45]],
  [/end_stone|purpur|chorus/, [220, 220, 170]],
  [/clay|terracotta|concrete/, [160, 130, 110]],
  [/flower|rose|tulip|daisy|orchid|allium|poppy|dandelion/, [210, 90, 120]],
  [/wheat|carrot|potato|beetroot|crop|sapling|fern|bush/, [120, 190, 70]]
]
const colorCache = new Map()
function blockColor (name) {
  let c = colorCache.get(name)
  if (c) return c
  c = [150, 150, 150]
  for (const [re, col] of COLOR_RULES) if (re.test(name)) { c = col; break }
  // Slight per-type variation so neighbouring types are distinguishable.
  let h = 0
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) & 0xff
  c = c.map(v => Math.max(0, Math.min(255, v + (h % 21) - 10)))
  colorCache.set(name, c)
  return c
}

const AIR = new Set(['air', 'cave_air', 'void_air', 'light', 'structure_void'])
const PASS_THROUGH = new Set(['air', 'cave_air', 'void_air', 'water', 'lava'])

// Fast block-name lookup: world.getBlockStateId(plainPos) ->
// registry.blocksByStateId. Falls back to bot.blockAt if unavailable.
function makeBlockLookup (bot) {
  const world = bot.world
  const byState = bot.registry && bot.registry.blocksByStateId
  const pos = { x: 0, y: 0, z: 0 }
  if (world && typeof world.getBlockStateId === 'function' && byState) {
    return (x, y, z) => {
      pos.x = x; pos.y = y; pos.z = z
      const id = world.getBlockStateId(pos)
      if (!id) return null // air or unloaded chunk
      const b = byState[id]
      return b ? b.name : null
    }
  }
  const Vec3 = require('vec3')
  return (x, y, z) => {
    const b = bot.blockAt(new Vec3(x, y, z))
    return b ? b.name : null
  }
}

// Voxel DDA raycast. Returns {name,x,y,z,dist,face} or null.
// face: 0=top(+y) 1=bottom 2=side-x 3=side-z (for shading).
function raycast (lookup, ox, oy, oz, dx, dy, dz, maxDist) {
  let x = Math.floor(ox); let y = Math.floor(oy); let z = Math.floor(oz)
  const stepX = dx > 0 ? 1 : -1
  const stepY = dy > 0 ? 1 : -1
  const stepZ = dz > 0 ? 1 : -1
  const tdx = dx !== 0 ? Math.abs(1 / dx) : Infinity
  const tdy = dy !== 0 ? Math.abs(1 / dy) : Infinity
  const tdz = dz !== 0 ? Math.abs(1 / dz) : Infinity
  let tmx = dx !== 0 ? ((dx > 0 ? x + 1 - ox : ox - x) * tdx) : Infinity
  let tmy = dy !== 0 ? ((dy > 0 ? y + 1 - oy : oy - y) * tdy) : Infinity
  let tmz = dz !== 0 ? ((dz > 0 ? z + 1 - oz : oz - z) * tdz) : Infinity
  let t = 0
  let face = 2
  let waterDist = -1
  for (let i = 0; i < 160; i++) {
    const name = lookup(x, y, z)
    if (name && !AIR.has(name)) {
      if (name === 'water' || name === 'lava') {
        if (waterDist < 0) waterDist = t
        // see through liquid, tinted later if nothing behind
      } else {
        return { name, x, y, z, dist: t, face, waterDist }
      }
    }
    if (tmx < tmy && tmx < tmz) { x += stepX; t = tmx; tmx += tdx; face = 2 }
    else if (tmy < tmz) { y += stepY; t = tmy; tmy += tdy; face = stepY > 0 ? 1 : 0 }
    else { z += stepZ; t = tmz; tmz += tdz; face = 3 }
    if (t > maxDist) break
  }
  if (waterDist >= 0) return { name: 'water', x, y, z, dist: waterDist, face, waterDist }
  return null
}

function basis (yaw, pitch) {
  const cp = Math.cos(pitch); const sp = Math.sin(pitch)
  const fwd = { x: -Math.sin(yaw) * cp, y: sp, z: -Math.cos(yaw) * cp }
  const right = { x: Math.cos(yaw), y: 0, z: -Math.sin(yaw) }
  // up = right x fwd
  const up = {
    x: right.y * fwd.z - right.z * fwd.y,
    y: right.z * fwd.x - right.x * fwd.z,
    z: right.x * fwd.y - right.y * fwd.x
  }
  return { fwd, right, up }
}

// --- Minimal PNG encoder (RGB, no filtering tricks) -------------------
const CRC_TABLE = (() => {
  const t = new Int32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c
  }
  return t
})()
function crc32 (buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
function pngChunk (type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}
function encodePng (width, height, rgb) {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8; ihdr[9] = 2 // 8-bit RGB
  const raw = Buffer.alloc(height * (1 + width * 3))
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 3)] = 0
    rgb.copy(raw, y * (1 + width * 3) + 1, y * width * 3, (y + 1) * width * 3)
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 3 })),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

// Render one frame. opts: {width,height,scale,maxDist,fovDeg}
// Returns {png, meta} where meta is the perception summary.
function renderVision (bot, opts = {}) {
  const t0 = Date.now()
  const W = opts.width || 80
  const H = opts.height || 50
  const scale = opts.scale || 4
  const maxDist = opts.maxDist || 40
  const fov = (opts.fovDeg || 75) * Math.PI / 180
  const tanF = Math.tan(fov / 2)
  const aspect = W / H

  const me = bot.entity
  const eye = {
    x: me.position.x,
    y: me.position.y + (me.eyeHeight || 1.62),
    z: me.position.z
  }
  const yaw = me.yaw; const pitch = me.pitch
  const { fwd, right, up } = basis(yaw, pitch)
  const lookup = makeBlockLookup(bot)

  const rgb = Buffer.alloc(W * H * 3)
  const depth = new Float32Array(W * H).fill(Infinity)
  const visibleBlocks = new Map() // name -> {count, nearest, pos}
  let center = null

  // Time of day for sky colour (bot.time.timeOfDay 0..24000, 6000=noon)
  const tod = bot.time ? bot.time.timeOfDay : 6000
  const day = tod > 0 && tod < 12000
  const dusk = (tod >= 11000 && tod < 13500) || (tod > 22500)
  const skyTop = day ? [110, 170, 235] : dusk ? [240, 150, 90] : [12, 16, 38]
  const skyBot = day ? [190, 220, 245] : dusk ? [250, 200, 140] : [30, 38, 70]

  for (let py = 0; py < H; py++) {
    const ny = (1 - (py + 0.5) / H * 2) * tanF
    for (let px = 0; px < W; px++) {
      const nx = ((px + 0.5) / W * 2 - 1) * tanF * aspect
      let dx = fwd.x + right.x * nx + up.x * ny
      let dy = fwd.y + right.y * nx + up.y * ny
      let dz = fwd.z + right.z * nx + up.z * ny
      const len = Math.hypot(dx, dy, dz); dx /= len; dy /= len; dz /= len
      const hit = raycast(lookup, eye.x, eye.y, eye.z, dx, dy, dz, maxDist)
      const idx = (py * W + px) * 3
      if (!hit) {
        const f = py / H
        rgb[idx] = skyTop[0] + (skyBot[0] - skyTop[0]) * f
        rgb[idx + 1] = skyTop[1] + (skyBot[1] - skyTop[1]) * f
        rgb[idx + 2] = skyTop[2] + (skyBot[2] - skyTop[2]) * f
        continue
      }
      depth[py * W + px] = hit.dist
      let [r, g, b] = blockColor(hit.name)
      const shade = hit.face === 0 ? 1 : hit.face === 1 ? 0.55 : hit.face === 2 ? 0.8 : 0.68
      const fog = Math.max(0.35, 1 - hit.dist / (maxDist * 1.15))
      r *= shade * fog; g *= shade * fog; b *= shade * fog
      if (hit.waterDist >= 0 && hit.name !== 'water') { r = r * 0.5 + 20; g = g * 0.6 + 40; b = b * 0.7 + 110 }
      rgb[idx] = r; rgb[idx + 1] = g; rgb[idx + 2] = b

      const vb = visibleBlocks.get(hit.name)
      if (!vb) visibleBlocks.set(hit.name, { count: 1, nearest: hit.dist, pos: { x: hit.x, y: hit.y, z: hit.z } })
      else {
        vb.count++
        if (hit.dist < vb.nearest) { vb.nearest = hit.dist; vb.pos = { x: hit.x, y: hit.y, z: hit.z } }
      }
      if (px === (W >> 1) && py === (H >> 1)) center = hit
    }
  }

  // Entities: project into view, occlusion-check with one ray each,
  // draw as coloured boxes (player cyan, hostile red, passive yellow,
  // item white) sized by distance.
  const visibleEntities = []
  const entities = Object.values(bot.entities || {})
    .filter(e => e && e !== me && e.position)
    .map(e => ({ e, d: me.position.distanceTo(e.position) }))
    .filter(o => o.d < maxDist)
    .sort((a, b) => b.d - a.d) // far first so near draws over
  for (const { e, d } of entities) {
    const cx = e.position.x - eye.x
    const cy = e.position.y + (e.height || 1.8) * 0.5 - eye.y
    const cz = e.position.z - eye.z
    const zc = cx * fwd.x + cy * fwd.y + cz * fwd.z
    if (zc < 0.3) continue
    const xc = cx * right.x + cy * right.y + cz * right.z
    const yc = cx * up.x + cy * up.y + cz * up.z
    const sx = (xc / (zc * tanF * aspect) * 0.5 + 0.5) * W
    const sy = (0.5 - yc / (zc * tanF) * 0.5) * H
    if (sx < -4 || sx > W + 4 || sy < -4 || sy > H + 4) continue
    // Occlusion: ray toward entity centre; blocked if a block is closer.
    const dist = Math.hypot(cx, cy, cz)
    const hit = raycast(lookup, eye.x, eye.y, eye.z, cx / dist, cy / dist, cz / dist, dist - 0.4)
    const occluded = Boolean(hit)
    const kind = e.type === 'player' ? 'player' : HOSTILE.has(e.name) ? 'hostile' : e.name === 'item' ? 'item' : 'passive'
    visibleEntities.push({
      type: e.name || e.type, username: e.username || null, kind,
      distance: Math.round(d * 10) / 10, occluded,
      position: { x: Math.round(e.position.x * 10) / 10, y: Math.round(e.position.y * 10) / 10, z: Math.round(e.position.z * 10) / 10 },
      screen: { x: Math.round(sx / W * 100) / 100, y: Math.round(sy / H * 100) / 100 }
    })
    if (occluded) continue
    const col = kind === 'player' ? [0, 230, 255] : kind === 'hostile' ? [255, 45, 45] : kind === 'item' ? [255, 255, 255] : [255, 210, 60]
    const hPx = Math.max(1, Math.min(H, (e.height || 1.8) / (2 * zc * tanF) * H))
    const wPx = Math.max(1, hPx * ((e.width || 0.6) / (e.height || 1.8)))
    const x0 = Math.round(sx - wPx / 2); const x1 = Math.round(sx + wPx / 2)
    const y0 = Math.round(sy - hPx / 2); const y1 = Math.round(sy + hPx / 2)
    for (let yy = Math.max(0, y0); yy < Math.min(H, y1); yy++) {
      for (let xx = Math.max(0, x0); xx < Math.min(W, x1); xx++) {
        if (depth[yy * W + xx] < zc - 0.5) continue
        const idx = (yy * W + xx) * 3
        const edge = xx === x0 || xx === x1 - 1 || yy === y0 || yy === y1 - 1
        rgb[idx] = edge ? 20 : col[0]
        rgb[idx + 1] = edge ? 20 : col[1]
        rgb[idx + 2] = edge ? 20 : col[2]
      }
    }
  }

  // Crosshair
  const cxp = W >> 1; const cyp = H >> 1
  for (const [ox, oy] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const idx = ((cyp + oy) * W + cxp + ox) * 3
    rgb[idx] = 255; rgb[idx + 1] = 255; rgb[idx + 2] = 255
  }
  // Health (red) / food (orange) bars along the bottom.
  const bar = (row, frac, col) => {
    const n = Math.round(Math.max(0, Math.min(1, frac || 0)) * (W - 4))
    for (let x = 2; x < 2 + n; x++) {
      const idx = (row * W + x) * 3
      rgb[idx] = col[0]; rgb[idx + 1] = col[1]; rgb[idx + 2] = col[2]
    }
  }
  bar(H - 2, (bot.health ?? 20) / 20, [230, 40, 40])
  bar(H - 1, (bot.food ?? 20) / 20, [240, 150, 40])

  // Upscale nearest-neighbour.
  const OW = W * scale; const OH = H * scale
  const out = Buffer.alloc(OW * OH * 3)
  for (let y = 0; y < OH; y++) {
    const sy = Math.floor(y / scale)
    for (let x = 0; x < OW; x++) {
      const sx = Math.floor(x / scale)
      const si = (sy * W + sx) * 3; const di = (y * OW + x) * 3
      out[di] = rgb[si]; out[di + 1] = rgb[si + 1]; out[di + 2] = rgb[si + 2]
    }
  }

  const blocks = [...visibleBlocks.entries()]
    .map(([name, v]) => ({ name, pixels: v.count, nearest: Math.round(v.nearest * 10) / 10, pos: v.pos }))
    .sort((a, b) => b.pixels - a.pixels)
  const seen = visibleEntities.filter(e => !e.occluded)
  const meta = {
    at: Date.now(),
    renderMs: Date.now() - t0,
    width: OW, height: OH, rayWidth: W, rayHeight: H,
    position: { x: Math.round(me.position.x * 10) / 10, y: Math.round(me.position.y * 10) / 10, z: Math.round(me.position.z * 10) / 10 },
    yawDeg: Math.round(yaw * 180 / Math.PI), pitchDeg: Math.round(pitch * 180 / Math.PI),
    health: bot.health ?? null, food: bot.food ?? null,
    centerBlock: center ? { name: center.name, x: center.x, y: center.y, z: center.z, distance: Math.round(center.dist * 10) / 10 } : null,
    visibleBlocks: blocks.slice(0, 12),
    visibleEntities: seen.sort((a, b) => a.distance - b.distance).slice(0, 12),
    occludedEntities: visibleEntities.filter(e => e.occluded).length,
    nearestVisibleLog: blocks.filter(b => /(_log|_stem)$/.test(b.name)).sort((a, b) => a.nearest - b.nearest)[0] || null,
    nearestVisibleStone: blocks.filter(b => /^(stone|cobblestone|deepslate)$/.test(b.name)).sort((a, b) => a.nearest - b.nearest)[0] || null,
    nearestVisibleHostile: seen.filter(e => e.kind === 'hostile').sort((a, b) => a.distance - b.distance)[0] || null,
    nearestVisiblePlayer: seen.filter(e => e.kind === 'player').sort((a, b) => a.distance - b.distance)[0] || null
  }
  return { png: encodePng(OW, OH, out), meta }
}

// Japanese one-liner of what is seen (for in-game chat replies).
function describeVision (meta) {
  if (!meta) return 'まだ見えてないよ'
  const parts = []
  if (meta.centerBlock) parts.push(`目の前は${meta.centerBlock.name}(${meta.centerBlock.distance}m)`)
  const tops = meta.visibleBlocks.slice(0, 3).map(b => b.name).join('・')
  if (tops) parts.push(`見えるのは${tops}`)
  for (const e of meta.visibleEntities.slice(0, 3)) {
    parts.push(`${e.username || e.type}が${e.distance}m`)
  }
  return parts.join('、') || '空が見えるよ'
}

module.exports = { renderVision, describeVision }
