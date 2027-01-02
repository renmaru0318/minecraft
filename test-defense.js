'use strict'
const assert = require('assert')
const { selectDefenseThreat, defenseThreatScore, parseChatInstruction } = require('./java-bot')

// Spider a little beyond the old 5m limit, close to renren: engage.
let t = selectDefenseThreat([
  { id: 1, name: 'spider', type: 'mob', distanceToBot: 5.2, distanceToUser: 3.4, closingToUser: 0.8 }
])
assert.strictEqual(t.name, 'spider')

// Spider that backed off to 9m but is closing again: still chase.
t = selectDefenseThreat([
  { id: 1, name: 'spider', type: 'mob', distanceToBot: 9, distanceToUser: 11, closingToBot: 1.2 }
])
assert.strictEqual(t.name, 'spider')

// Distant unrelated zombie not closing: do not hunt it.
assert.strictEqual(selectDefenseThreat([
  { id: 2, name: 'zombie', type: 'mob', distanceToBot: 15, distanceToUser: 17, closingToBot: 0, closingToUser: 0 }
]), null)

// Very far mob even if closing: outside defence radius.
assert.strictEqual(selectDefenseThreat([
  { id: 3, name: 'zombie', type: 'mob', distanceToBot: 25, distanceToUser: 24, closingToBot: 2 }
]), null)

// Players are never threats, however close.
assert.strictEqual(selectDefenseThreat([
  { id: 4, name: 'player', type: 'player', distanceToBot: 1, distanceToUser: 1, closingToBot: 3 }
]), null)
assert.strictEqual(defenseThreatScore(
  { name: 'zombie', type: 'player', distanceToBot: 1, distanceToUser: 1 }), -Infinity)

// Skeleton shooting from range (recent damage / arrow): engage.
t = selectDefenseThreat([
  { id: 5, name: 'skeleton', type: 'mob', distanceToBot: 14, distanceToUser: 15, recentDamage: true, arrowNear: true }
])
assert.strictEqual(t.name, 'skeleton')

// Creeper approaching renren outranks a farther zombie.
t = selectDefenseThreat([
  { id: 6, name: 'zombie', type: 'mob', distanceToBot: 6, distanceToUser: 9 },
  { id: 7, name: 'creeper', type: 'mob', distanceToBot: 8, distanceToUser: 5, closingToUser: 1 }
])
assert.strictEqual(t.name, 'creeper')

// Passive mobs ignored; neutral enderman far away ignored.
assert.strictEqual(selectDefenseThreat([
  { id: 8, name: 'cow', type: 'mob', distanceToBot: 2, distanceToUser: 2 },
  { id: 9, name: 'enderman', type: 'mob', distanceToBot: 12, distanceToUser: 12, closingToBot: 0.2 }
]), null)

// Standing rule phrase parses to defense on.
assert.strictEqual(parseChatInstruction('俺とか君を襲うものがいたらたおして').command, 'defense on')
assert.strictEqual(parseChatInstruction('おそわれたらまもって').command, 'defense on')

console.log('test-defense ok')
