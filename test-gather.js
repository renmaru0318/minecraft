'use strict'
// Gathering errand parsing + ore table sanity (no server needed).
const assert = require('assert')
const { parseChatInstruction, ORES, JavaBot } = require('./java-bot.js')

const cmd = (t) => (parseChatInstruction(t) || {}).command
assert.strictEqual(cmd('洞窟行って鉄ほってきて'), 'gather iron')
assert.strictEqual(cmd('鉄掘ってきて'), 'gather iron')
assert.strictEqual(cmd('鉄を8個掘って'), 'gather iron 8')
assert.strictEqual(cmd('洞窟行って鉄掘って来て'), 'gather iron') // not follow
assert.strictEqual(cmd('石炭掘ってきて'), 'gather coal')
assert.strictEqual(cmd('銅を5個集めてきて'), 'gather copper 5')
assert.strictEqual(cmd('ダイヤ3個掘ってきて'), 'gather diamond 3')
assert.strictEqual(cmd('木集めてきて'), 'gather wood')
assert.strictEqual(cmd('石集めてきて'), 'gather stone')
assert.strictEqual(cmd('食料探してきて'), 'gather food')
assert.strictEqual(cmd('肉持ってきて'), 'gather food')
// Existing instructions keep their meaning.
assert.strictEqual(cmd('木掘って'), 'chop 3')
assert.strictEqual(cmd('石掘って'), 'mine stone 3')
assert.strictEqual(cmd('掘って'), 'dig')
assert.strictEqual(cmd('ついてきて'), 'follow start')
assert.strictEqual(cmd('鉄掘るのやめて'), 'stop')

// Ore table: iron needs a stone+ pickaxe, coal only wooden+.
assert.strictEqual(ORES.iron.minRank, 2)
assert.ok(ORES.iron.blocks.includes('deepslate_iron_ore'))
assert.ok(ORES.iron.dropRe.test('raw_iron'))
assert.strictEqual(ORES.coal.minRank, 1)
assert.strictEqual(ORES.diamond.minRank, 3)
for (const cfg of Object.values(ORES)) {
  assert.ok(cfg.blocks.length >= 2, cfg.key)
  assert.ok(cfg.defaultCount >= 1, cfg.key)
}

// Pickaxe ranks.
const bot = new JavaBot('Muse')
assert.strictEqual(bot.pickaxeRank('wooden_pickaxe'), 1)
assert.strictEqual(bot.pickaxeRank('stone_pickaxe'), 2)
assert.strictEqual(bot.pickaxeRank('iron_pickaxe'), 3)
assert.strictEqual(bot.pickaxeRank('diamond_pickaxe'), 4)
assert.strictEqual(bot.pickaxeRank('stick'), 0)
assert.strictEqual(bot.pickaxeRank(null), 0)

console.log('test-gather: all passed')
