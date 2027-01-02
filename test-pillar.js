'use strict'
// Pillar-up block choice + when-to-pillar decision.
const assert = require('assert')
const { pillarItemRank, choosePillarItem, shouldPillar, parseChatInstruction } = require('./java-bot.js')

// Cheap full blocks first; cobblestone saved for tools when possible.
assert.strictEqual(choosePillarItem([
  { name: 'cobblestone', count: 9 }, { name: 'dirt', count: 1 }
]).name, 'dirt')
assert.strictEqual(choosePillarItem([
  { name: 'cobblestone', count: 9 }, { name: 'oak_planks', count: 2 }
]).name, 'oak_planks')
assert.strictEqual(choosePillarItem([{ name: 'cobblestone', count: 5 }]).name, 'cobblestone')
// Never spend workstations / falling / partial blocks as a step.
for (const name of ['crafting_table', 'furnace', 'chest', 'sand', 'gravel',
  'leaf_litter', 'torch', 'stick', 'wooden_pickaxe', 'tnt', 'oak_leaves']) {
  assert.strictEqual(pillarItemRank(name), -1, name)
  assert.strictEqual(choosePillarItem([{ name, count: 3 }]), null, name)
}

// One-block step: Space alone. Real hole + stalled: pillar.
assert.strictEqual(shouldPillar({ vertical: 1, flat: 2, stalled: true, hasBlock: true }), false)
assert.strictEqual(shouldPillar({ vertical: 4, flat: 4, stalled: true, hasBlock: true }), true)
assert.strictEqual(shouldPillar({ vertical: 4, flat: 4, stalled: false, hasBlock: true }), false)
assert.strictEqual(shouldPillar({ vertical: 4, flat: 2, stalled: false, hasBlock: true }), true)
assert.strictEqual(shouldPillar({ vertical: 4, flat: 20, stalled: true, hasBlock: true }), false)
assert.strictEqual(shouldPillar({ vertical: 4, flat: 4, stalled: true, hasBlock: false }), false)
assert.strictEqual(shouldPillar({ vertical: 4, flat: 4, stalled: true, attempts: 8, hasBlock: true }), false)

// Renren's wording maps to the climb, not a plain jump/place.
assert.strictEqual(parseChatInstruction('ジャンプして足元にブロック置いて登って').command, 'pillar 3')
assert.strictEqual(parseChatInstruction('したむいたままのぼって').command, 'pillar 3')

console.log('test-pillar: all passed')
