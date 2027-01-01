'use strict'
// Local smoke test: HTTP endpoint auth + command acceptance + UDP self-test.
// Does NOT join a real world (that needs outbound UDP + device-code approval).
const { spawn } = require('child_process')

const PORT = 18765
const TOKEN = 'local-test-token'
const base = `http://127.0.0.1:${PORT}`

async function req (method, path, { token, body } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  })
  let json = null
  try { json = await res.json() } catch {}
  return { status: res.status, json }
}

function check (name, cond, extra = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name} ${extra}`)
  if (!cond) process.exitCode = 1
}

async function main () {
  const child = spawn(process.execPath, ['server.js'], {
    cwd: __dirname,
    env: { ...process.env, PORT: String(PORT), CONTROL_TOKEN: TOKEN },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { out += d })

  // wait for health
  let up = false
  for (let i = 0; i < 50 && !up; i++) {
    try { const r = await req('GET', '/'); up = r.status === 200 } catch {}
    if (!up) await new Promise(r => setTimeout(r, 200))
  }
  check('health endpoint public', up)

  const noToken = await req('GET', '/status')
  check('status without token -> 401', noToken.status === 401, JSON.stringify(noToken.json))

  const badToken = await req('POST', '/command', { token: 'wrong', body: { command: 'jump' } })
  check('command with wrong token -> 401', badToken.status === 401)

  const status = await req('GET', '/status', { token: TOKEN })
  check('status with token -> 200', status.status === 200 && status.json.username === 'Muse3959' && status.json.hostGamertag === 'renmaru0318',
    JSON.stringify({ username: status.json?.username, host: status.json?.hostGamertag, phase: status.json?.phase }))

  const cmd = await req('POST', '/command', { token: TOKEN, body: { command: 'jump' } })
  check('command accepted (not spawned yet is expected)', cmd.status === 200 && cmd.json.result === 'not spawned yet', JSON.stringify(cmd.json))

  const auth = await req('GET', '/auth/status', { token: TOKEN })
  check('auth status -> idle, no code', auth.status === 200 && auth.json.phase === 'idle' && auth.json.deviceCode === null)

  const udp = await req('POST', '/udp-test', { token: TOKEN })
  check('udp-test endpoint responds', udp.status === 200 && typeof udp.json.udpTest.ok === 'boolean',
    JSON.stringify(udp.json.udpTest))
  console.log('NOTE udp-test result above: on this VM outbound UDP is blocked (EPERM),',
    'so ok=false here is expected. On Render, ok=true would prove WebRTC can work.')

  const exp = await req('GET', '/auth/cache/export', { token: TOKEN })
  check('cache export responds', exp.status === 200 && typeof exp.json.AUTH_CACHE_B64 === 'string')

  child.kill('SIGTERM')
  await new Promise(r => child.on('exit', r))
  console.log('--- server log ---')
  console.log(out.trim())
}

main().catch(e => { console.error(e); process.exit(1) })
