'use strict'
// Packet-level verification of entity tracking + combat loop (no server;
// this VM blocks UDP). Simulates add_entity/move/remove/respawn packets
// into BotCore and round-trips every packet the bot queues through
// bedrock-protocol's serializer for 1.26.70 (protocol 2259).
const { EventEmitter } = require('events')
const { BotCore } = require('./bot-core')

let createSerializer, createDeserializer
try {
  ;({ createSerializer, createDeserializer } = require('bedrock-protocol/src/transforms/serializer'))
} catch {
  ;({ createSerializer, createDeserializer } = require('../bot/node_modules/bedrock-protocol/src/transforms/serializer'))
}

const captured = []
const client = new EventEmitter()
client.queue = (name, params) => captured.push({ name, params })

const core = new BotCore('Muse3959')
core.attach(client)

let failures = 0
function check (name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`)
  if (!cond) failures++
}

client.emit('start_game', { player_position: { x: 0.5, y: 64, z: 0.5 }, rotation: { x: 0, z: 0 }, runtime_entity_id: 42n, player_gamemode: 'survival' })
client.emit('spawn')
core.state.position = { x: 0.5, y: 64, z: 0.5 }
core.state.groundY = 64

// A dragon high above, a crystal, and an enderman 10 blocks east
client.emit('add_entity', {
  unique_id: 1001n, runtime_id: 101n, entity_type: 'minecraft:ender_dragon',
  position: { x: 30, y: 90, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0,
  attributes: [{ name: 'minecraft:health', min: 0, value: 200, max: 200 }]
})
client.emit('add_entity', {
  unique_id: 1002n, runtime_id: 102n, entity_type: 'minecraft:ender_crystal',
  position: { x: 20, y: 80, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0, attributes: []
})
client.emit('add_entity', {
  unique_id: 1003n, runtime_id: 103n, entity_type: 'minecraft:enderman',
  position: { x: 10.5, y: 64, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, yaw: 0, pitch: 0,
  attributes: [{ name: 'minecraft:health', min: 0, value: 40, max: 40 }]
})

check('entities tracked', core.state.entities.size === 3, `size=${core.state.entities.size}`)
const dragon = JSON.parse(core.handleCommand('dragon'))
check('dragon status sees dragon+crystal+enderman',
  dragon.dragon.length === 1 && dragon.crystals.length === 1 && dragon.endermen === 1,
  JSON.stringify({ d: dragon.dragon.length, c: dragon.crystals.length, e: dragon.endermen }))
check('dragon health tracked', dragon.dragon[0].health === 200)

// move_entity_delta updates position
client.emit('move_entity_delta', { runtime_entity_id: 103n, x: 9.5, on_ground: true, force_move: false, force_move_local_entity: false, force_completion: false, ticks: 1n })
check('move_entity_delta applied', core.state.entities.get('103').position.x === 9.5)

// combat: close in from 9 blocks and attack
const startReply = core.handleCommand('combat start enderman')
check('combat started', /combat started/.test(startReply), startReply)
const xBefore = core.state.position.x
for (let i = 0; i < 60; i++) core.stepMovement()
const distAfter = Math.abs(core.state.entities.get('103').position.x - core.state.position.x)
check('combat closed distance', core.state.position.x > xBefore && distAfter <= 3.1,
  `x ${xBefore} -> ${core.state.position.x.toFixed(2)}, dist=${distAfter.toFixed(2)}`)
const attacks = captured.filter(p => p.name === 'inventory_transaction' &&
  p.params.transaction.transaction_data.entity_runtime_id === 103n)
check('combat attack packets sent', attacks.length >= 1, `attacks=${attacks.length}`)
check('combat facing target (yaw ~ -90 for +x)', Math.abs(core.state.yaw - (-90)) < 1, `yaw=${core.state.yaw}`)

// low health retreat
client.emit('update_attributes', {
  runtime_entity_id: 42n, tick: 1n,
  attributes: [
    { min: 0, max: 20, current: 4, default_min: 0, default_max: 20, default: 20, name: 'minecraft:health', modifiers: [] },
    { min: 0, max: 20, current: 18, default_min: 0, default_max: 20, default: 20, name: 'minecraft:player.hunger', modifiers: [] }
  ]
})
check('self health/hunger tracked', core.state.health === 4 && core.state.hunger === 18)
core.handleCommand('combat stop')
core.handleCommand('combat start enderman 6') // retreat at health <= 6
core.stepMovement()
check('low-health retreat triggers flee', core.state.combat === null && core.state.fleeUntil > Date.now(),
  core.state.lastCombatResult || '')
const xFlee = core.state.position.x
for (let i = 0; i < 20; i++) core.stepMovement()
check('flee moves away from target', core.state.position.x < xFlee, `x ${xFlee.toFixed(2)} -> ${core.state.position.x.toFixed(2)}`)

// target removal ends combat
core.state.health = 20
core.state.fleeUntil = 0
core.handleCommand('combat start enderman')
client.emit('remove_entity', { entity_id_self: 1003n })
check('remove_entity ends combat', core.state.combat === null && !core.state.entities.has('103'),
  core.state.lastCombatResult || '')

// respawn handshake reply
const beforeRespawn = captured.length
client.emit('respawn', { position: { x: 0.5, y: 64, z: 0.5 }, state: 1, runtime_entity_id: 42n })
const respawnReply = captured.slice(beforeRespawn).find(p => p.name === 'respawn')
check('respawn ready -> client-ready reply', Boolean(respawnReply) && respawnReply.params.state === 2)

// existing commands still work
check('jump still works', core.handleCommand('jump') === 'jump started')
check('attack filter with no match swings', /swing sent/.test(core.handleCommand('attack zombie')))

// round-trip all queued packets
const ser = createSerializer('1.26.70')
const des = createDeserializer('1.26.70')
let rtFailures = 0
const counts = {}
for (const p of captured) {
  try {
    const buf = ser.createPacketBuffer({ name: p.name, params: p.params })
    const parsed = des.parsePacketBuffer(buf)
    if (parsed.data.name !== p.name) throw new Error(`name mismatch ${parsed.data.name}`)
    counts[p.name] = (counts[p.name] || 0) + 1
  } catch (e) {
    rtFailures++
    console.log(`ROUNDTRIP FAIL ${p.name}: ${e.message}`)
  }
}
check('packet round-trip 1.26.70', rtFailures === 0, JSON.stringify(counts))
console.log(`TOTAL captured=${captured.length} failures=${failures + rtFailures}`)
core.detach()
process.exit(failures + rtFailures ? 1 : 0)
