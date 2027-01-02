'use strict'
// Fast smooth look timing/easing + one-animation aim (no server needed).
const assert = require('assert')
const { JavaBot, lookTurnPlan, easeOutCubic } = require('./java-bot.js')

assert.deepStrictEqual(lookTurnPlan(0.01), { durationMs: 0, frameMs: 25, steps: 0 })
assert.strictEqual(lookTurnPlan(0.1).durationMs, 50)
assert.ok(lookTurnPlan(Math.PI / 2).durationMs >= 150)
assert.ok(lookTurnPlan(Math.PI / 2).durationMs <= 220)
assert.strictEqual(lookTurnPlan(Math.PI).durationMs, 280)
assert.ok(lookTurnPlan(Math.PI, 0.65).durationMs < lookTurnPlan(Math.PI).durationMs)
assert.strictEqual(lookTurnPlan(Math.PI).frameMs, 25)
assert.ok(lookTurnPlan(Math.PI).steps >= 10)

assert.strictEqual(easeOutCubic(0), 0)
assert.strictEqual(easeOutCubic(1), 1)
assert.ok(easeOutCubic(0.25) > 0.25) // fast start
assert.ok(easeOutCubic(0.75) - easeOutCubic(0.5) >
  easeOutCubic(1) - easeOutCubic(0.75)) // gentle finish

async function main () {
  const bot = new JavaBot('Muse')
  const calls = []
  bot.bot = {
    entity: {
      yaw: 0,
      pitch: 0,
      eyeHeight: 1.62,
      position: {
        x: 0, y: 64, z: 0,
        offset (x, y, z) { return { x: this.x + x, y: this.y + y, z: this.z + z } }
      }
    },
    async look (yaw, pitch, force) {
      calls.push({ yaw, pitch, force, at: Date.now() })
      this.entity.yaw = yaw
      this.entity.pitch = pitch
    }
  }

  const started = Date.now()
  // Point behind the bot: a half-turn should be one ~280ms flick,
  // with many intermediate updates rather than one snap.
  const ok = await bot.smoothLookAt({ x: 0, y: 65.62, z: 10 }, true)
  const elapsed = Date.now() - started
  assert.strictEqual(ok, true)
  assert.ok(calls.length >= 10, `expected many look updates, got ${calls.length}`)
  assert.ok(elapsed >= 200 && elapsed <= 450, `half-turn elapsed ${elapsed}ms`)
  assert.ok(Math.abs(Math.abs(calls.at(-1).yaw) - Math.PI) < 0.001)
  assert.ok(calls.every(c => c.force === true))
  const firstStep = Math.abs(calls[0].yaw)
  const lastStep = Math.abs(calls.at(-1).yaw - calls.at(-2).yaw)
  assert.ok(firstStep > lastStep, 'ease-out should start faster than it finishes')

  // Calm view: tiny non-force corrections and repeated same-target
  // calls do not move the head again.
  const before = calls.length
  await bot.smoothLookAt({ x: 0.2, y: 65.62, z: 10 }, false)
  assert.strictEqual(calls.length, before)
  assert.ok(bot.lookStats.skipped >= 1)
  await bot.smoothLookAt({ x: 10, y: 65.62, z: 0 }, false)
  const afterTurn = calls.length
  assert.ok(afterTurn > before)
  await bot.smoothLookAt({ x: 10, y: 65.62, z: 0 }, false)
  assert.strictEqual(calls.length, afterTurn)

  console.log('test-look: all passed')
}

main().catch(err => { console.error(err); process.exit(1) })
