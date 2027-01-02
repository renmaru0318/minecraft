'use strict'
// Local A* must route around a wall and refuse a >3-block drop.
const assert = require('assert')
const { findWalkPath } = require('./java-bot.js')

function world (walls = new Set(), holes = new Set()) {
  return ({ x, y, z }) => {
    const key = `${x},${y},${z}`
    if (walls.has(key)) return { name: 'stone', boundingBox: 'block' }
    if (y === 63 && !holes.has(`${x},${z}`)) return { name: 'grass_block', boundingBox: 'block' }
    if (y < 63 && holes.has(`${x},${z}`) && y >= 58) return { name: 'air', boundingBox: 'empty' }
    if (y === 57 && holes.has(`${x},${z}`)) return { name: 'stone', boundingBox: 'block' }
    return { name: 'air', boundingBox: 'empty' }
  }
}

// Wall across x=2 except a gap at z=3: path must use the gap.
const walls = new Set()
for (let z = -4; z <= 4; z++) if (z !== 3) { walls.add(`2,64,${z}`); walls.add(`2,65,${z}`) }
const around = findWalkPath(world(walls), { x: 0, y: 64, z: 0 }, { x: 5, y: 64, z: 0 })
assert.ok(around, 'path around wall exists')
assert.ok(around.some(n => n.z === 3), 'path uses the gap')

// A six-deep trench across the whole route is not a safe drop.
const holes = new Set()
for (let z = -8; z <= 8; z++) holes.add(`2,${z}`)
const unsafe = findWalkPath(world(new Set(), holes), { x: 0, y: 64, z: 0 }, { x: 5, y: 64, z: 0 }, 3000)
assert.ok(!unsafe || unsafe.every(n => n.y >= 63), 'path never drops into trench')

console.log('test-navigation: all passed')
