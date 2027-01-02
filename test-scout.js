'use strict'
// Village/lava-lake scout evidence + chat parsing (no server needed).
const assert = require('assert')
const {
  parseChatInstruction, scoutDirection,
  clusterSurfaceLava, evaluateVillageEvidence
} = require('./java-bot.js')

assert.strictEqual(
  parseChatInstruction('村か溶岩湖探してきて座標おしえて').command,
  'scout village-lava')
assert.strictEqual(parseChatInstruction('溶岩湖見つけて').command, 'scout village-lava')
assert.strictEqual(parseChatInstruction('鉄掘ってきて').command, 'gather iron')

assert.deepStrictEqual(
  scoutDirection({ x: 0, z: 0 }, { x: 30, z: -40 }),
  { label: '北東', distance: 50 })
assert.strictEqual(scoutDirection({ x: 0, z: 0 }, { x: 0, z: 10 }).label, '南')

// One lava block / a narrow fall is not a lake; a broad pool is.
assert.strictEqual(clusterSurfaceLava([{ x: 0, y: 64, z: 0 }])[0].count, 1)
const pool = []
for (let x = 0; x < 5; x++) for (let z = 0; z < 4; z++) {
  pool.push({ x, y: 64, z })
}
const lake = clusterSurfaceLava(pool)[0]
assert.strictEqual(lake.count, 20)
assert.strictEqual(lake.width, 5)
assert.strictEqual(lake.depth, 4)

// A lone villager or scattered man-made blocks are not enough.
assert.strictEqual(evaluateVillageEvidence({
  villagers: [{ x: 0, y: 64, z: 0 }]
}), null)
assert.strictEqual(evaluateVillageEvidence({
  houses: [{ x: 0, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }]
}), null)

// Villagers plus village blocks, and a bell-centred village, both count.
const village = evaluateVillageEvidence({
  villagers: [{ x: 1, y: 64, z: 1 }, { x: 4, y: 64, z: 2 }],
  bells: [{ x: 0, y: 65, z: 0 }],
  workstations: [{ x: 3, y: 64, z: 0 }],
  farms: [{ x: 6, y: 64, z: 4 }],
  beds: [{ x: 2, y: 64, z: 5 }],
  houses: [{ x: 1, y: 64, z: 3 }]
})
assert.ok(village)
assert.deepStrictEqual(village.center, { x: 0, y: 65, z: 0 })
assert.strictEqual(village.counts.villagers, 2)

console.log('test-scout: all passed')
