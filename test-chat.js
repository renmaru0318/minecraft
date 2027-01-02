'use strict'
// Chat intent + instruction queue regression tests (no server needed).
const assert = require('assert')
const {
  parseChatInstruction, normalizeJapanese, describeInstructionResult, JavaBot
} = require('./java-bot.js')

const cmd = (t) => (parseChatInstruction(t) || {}).command

// Spelling variation all means the same craft job.
for (const t of [
  'いしのけんつくって', '石の剣作って', '石の剣つくって',
  'イシノケンツクッテ', '石剣ほしい', '石の剣ください', 'いしのけん'
]) assert.strictEqual(cmd(t), 'craft stone_sword', t)
assert.strictEqual(normalizeJapanese('石の剣作って'), 'いしのけんつくって')
assert.strictEqual(cmd('けんつくって'), 'craft sword')
assert.strictEqual(cmd('つるはし作って'), 'craft pickaxe')
assert.strictEqual(cmd('鉄の剣ほしい'), 'craft iron_sword') // not iron gathering
assert.strictEqual(cmd('洞窟行って鉄ほってきて'), 'gather iron')
assert.strictEqual(cmd('もちものおとして'), 'drop all') // not inventory display
assert.strictEqual(cmd('持ち物見せて'), '__inventory__')
assert.strictEqual(cmd('鉄掘るのやめて'), 'stop')
// Unknown wording is answered, never silently dropped.
assert.ok(parseChatInstruction('なんかやって').reply.includes('聞こえてる'))
assert.strictEqual(
  describeInstructionResult({}, 'crafted stone_sword x1 at crafting table'),
  '石の剣できたよ！手に持ってるよ✨')

async function main () {
  // Ack and report both survive the chat rate limiter (FIFO queue).
  const bot = new JavaBot('Muse')
  const sent = []
  bot.phase = 'spawned'
  bot.bot = { chat: (t) => sent.push(t), entity: { position: null } }
  bot._lastBotChatAt = Date.now()
  bot.botChat('了解！石の剣作るね！', true)
  bot.botChat('石の剣できたよ！', true)
  assert.strictEqual(bot._chatQueue.length, 2)
  bot._lastBotChatAt = 0
  if (bot._chatTimer) { clearTimeout(bot._chatTimer); bot._chatTimer = null }
  bot.pumpBotChat()
  assert.deepStrictEqual(sent, ['了解！石の剣作るね！'])
  assert.strictEqual(bot._chatQueue.length, 1)
  if (bot._chatTimer) clearTimeout(bot._chatTimer)

  // A newer instruction replaces pending work; the old job's late
  // completion does not report over it.
  const q = new JavaBot('Muse')
  const chats = []
  q.phase = 'spawned'
  q.bot = {
    chat: (t) => chats.push(t),
    entity: { yaw: 0, pitch: 0, position: { x: 0, y: 64, z: 0 } },
    health: 20
  }
  q.bot.health = 20
  const executed = []
  q.executeChatJob = async (job) => {
    executed.push(job.command)
    await new Promise(r => setTimeout(r, job.command === 'craft stone_sword' ? 60 : 5))
    return job.command === 'craft stone_sword' ? 'crafted stone_sword x1' : 'jumped'
  }
  q.startFollow = () => 'follow started'
  await q.handleChatInstruction('.renmaru0318', 'いしのけんつくって')
  await new Promise(r => setTimeout(r, 10))
  await q.handleChatInstruction('.renmaru0318', 'ジャンプして')
  await new Promise(r => setTimeout(r, 160))
  assert.deepStrictEqual(executed, ['craft stone_sword', 'jump'])
  assert.ok(chats.some(t => t.includes('石の剣作るね')), chats.join('/'))
  assert.ok(!chats.some(t => t.includes('石の剣できた')), chats.join('/'))
  if (q._chatTimer) clearTimeout(q._chatTimer)

  // Instruction received while not spawned is kept, then run.
  const d = new JavaBot('Muse')
  d.phase = 'disconnected'
  d.bot = null
  let ran = null
  d.executeChatJob = async (job) => { ran = job.command; return 'crafted stone_sword x1' }
  d.startFollow = () => 'follow started'
  await d.handleChatInstruction('renmaru0318', '石の剣作って')
  assert.strictEqual(d.pendingInstruction.command, 'craft stone_sword')
  d.phase = 'spawned'
  d.bot = { chat: () => {}, entity: { yaw: 0, pitch: 0 }, health: 20 }
  d.bot.health = 20
  await d.runInstructionQueue()
  assert.strictEqual(ran, 'craft stone_sword')
  if (d._chatTimer) clearTimeout(d._chatTimer)

  console.log('test-chat: all passed')
}

main().catch(e => { console.error(e); process.exit(1) })
