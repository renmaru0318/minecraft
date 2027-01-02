'use strict'
// Dropped-item status regression tests (no server needed).
const assert = require('assert')
const { JavaBot, droppedItemInfo } = require('./java-bot.js')
const { Vec3 } = require('vec3')

assert.deepStrictEqual(
  droppedItemInfo({
    name: 'item',
    getDroppedItem: () => ({ name: 'oak_log', displayName: 'Oak Log', count: 8, type: 137 })
  }),
  { name: 'oak_log', displayName: 'Oak Log', count: 8, type: 137 })

// Metadata fallback resolves an item id through the registry.
assert.deepStrictEqual(
  droppedItemInfo(
    { name: 'item', metadata: [0, { itemId: 42, itemCount: 3 }] },
    { itemsById: { 42: { name: 'apple', displayName: 'Apple' } } }),
  { name: 'apple', displayName: 'Apple', count: 3, type: 42 })

assert.strictEqual(droppedItemInfo({ name: 'zombie', metadata: [{ name: 'apple', count: 1 }] }), null)
assert.strictEqual(droppedItemInfo({ name: 'item', getDroppedItem: () => { throw new Error('bad metadata') }, metadata: [] }), null)

const bot = new JavaBot('Muse')
bot.phase = 'spawned'
const me = { id: 1, name: 'player', position: new Vec3(0, 64, 0) }
bot.bot = {
  entity: me,
  entities: {
    1: me,
    2: {
      id: 2,
      name: 'item',
      position: new Vec3(3, 64, 4),
      metadata: [],
      getDroppedItem: () => ({ name: 'oak_log', displayName: 'Oak Log', count: 8, type: 137 })
    },
    3: { id: 3, name: 'chicken', position: new Vec3(1, 64, 0), metadata: [] }
  },
  players: { Muse: {} },
  health: 20,
  food: 20,
  heldItem: null,
  inventory: { items: () => [] },
  registry: { itemsById: {} }
}

const status = bot.status()
const dropped = status.entities.find(e => e.type === 'item')
assert.strictEqual(dropped.itemName, 'oak_log')
assert.strictEqual(dropped.itemCount, 8)
assert.deepStrictEqual(status.nearbyItems, [{
  id: 2,
  name: 'oak_log',
  displayName: 'Oak Log',
  count: 8,
  position: { x: 3, y: 64, z: 4 },
  distance: 5
}])
assert.strictEqual(bot.entityList('oak_log').length, 1)

console.log('test-items: all passed')
