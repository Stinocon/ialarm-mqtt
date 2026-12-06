#!/usr/bin/env node
/**
 * Read-only probe of the panel's hidden commands, for maintenance sessions:
 *
 *   GetNet      identity check, proves the session works
 *   GetLog      event log pull with an adaptive window and a per-zone digest
 *   GetEvents   the panel's event-report configuration list
 *   GetSensor   static per-zone configuration table
 *   GetZoneType the zone-type enum
 *
 * Usage (inside the add-on container the credentials in /data/options.json are
 * picked up automatically):
 *
 *   node bin/panel-probe.js [--window-days 7] [--events --sensor --zonetypes]
 *                           [--out report.json]
 *   node bin/panel-probe.js --host 192.168.0.10 --port 18034 \
 *                           --username admin --password secret
 *   node bin/panel-probe.js --config /data/options.json
 *
 * Never sends a write command, never logs credentials, prints a compact
 * summary and writes the full dump to the report file.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { MeianSocket } from 'ialarm'
import { fetchLogPages, injectExplorationCommands } from '../utils/panel-probe.js'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseArgs (argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        args[key] = next
        i++
      } else {
        args[key] = true
      }
    } else {
      args._.push(a)
    }
  }
  return args
}

/**
 * Credentials come from the add-on options when running inside the container,
 * from explicit arguments otherwise. Only non-secret fields are ever logged.
 */
function resolveConnection (args) {
  const configPath = args.config || (existsSync('/data/options.json') ? '/data/options.json' : null)
  if (configPath && existsSync(configPath)) {
    const options = JSON.parse(readFileSync(configPath, 'utf8'))
    const server = options.server || {}
    return {
      source: configPath,
      host: args.host || server.host,
      port: parseInt(args.port || server.port || '18034', 10),
      username: args.username || server.username,
      password: args.password || server.password
    }
  }
  return {
    source: 'arguments',
    host: args.host,
    port: parseInt(args.port || '18034', 10),
    username: args.username,
    password: args.password
  }
}

async function waitForReady (socket, timeoutMs = 15000) {
  const start = Date.now()
  while (!socket.connection.status.isReady()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('connect timeout: ' + socket.connection.status.text())
    }
    await sleep(500)
  }
}

async function sendOne (socket, command, args, timeoutMs = 12000) {
  return new Promise(resolve => {
    let settled = false
    const onResponse = resp => {
      if (settled) return
      settled = true
      socket.onResponse(null)
      socket.onError(null)
      clearTimeout(timer)
      resolve({ ok: true, resp })
    }
    const onError = e => {
      if (settled) return
      settled = true
      socket.onResponse(null)
      socket.onError(null)
      clearTimeout(timer)
      resolve({ ok: false, error: String((e && e.message) || e) })
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.onResponse(null)
      socket.onError(null)
      resolve({ ok: false, error: 'timeout after ' + timeoutMs + 'ms' })
    }, timeoutMs)
    socket.onResponse(onResponse)
    socket.onError(onError)
    socket.executeCommand([command], [args]).then(res => {
      // executeCommand also resolves with the payload; first signal wins
      if (settled) return
      settled = true
      socket.onResponse(null)
      socket.onError(null)
      clearTimeout(timer)
      resolve({ ok: !res || !res.error, resp: res, error: res && res.error ? String(res.error) : null })
    }).catch(e => {
      if (settled) return
      settled = true
      socket.onResponse(null)
      socket.onError(null)
      clearTimeout(timer)
      resolve({ ok: false, error: String((e && e.message) || e) })
    })
  })
}

function summarizeRawCommand (command, res) {
  const data = res.resp && res.resp.payloads && res.resp.payloads.data && res.resp.payloads.data[command]
  const pages = Array.isArray(data) ? data : [data]
  const first = pages[0]
  const host = first && first.Root && first.Root.Host && first.Root.Host[command]
  if (!host) {
    return { ok: res.ok, note: 'unparsed response kept in the report' }
  }
  const summary = {}
  for (const [key, value] of Object.entries(host)) {
    if (value && typeof value === 'object' && 'value' in value) {
      summary[key] = value.value
    }
  }
  return { ok: res.ok, keys: Object.keys(host), fields: summary }
}

async function main () {
  const args = parseArgs(process.argv.slice(2))
  const conn = resolveConnection(args)
  if (!conn.host || !conn.username || !conn.password) {
    console.error('Missing connection details. Provide --host/--username/--password, --config, or run inside the add-on container.')
    process.exit(2)
  }
  const windowDays = parseFloat(args['window-days'] || '7')
  const runLog = args.log !== false && args.all !== false
  const runEvents = !!args.events || !!args.all
  const runSensor = !!args.sensor || !!args.all
  const runZoneTypes = !!args.zonetypes || !!args.all

  injectExplorationCommands()
  const socket = MeianSocket(conn.host, conn.port, conn.username, conn.password, 'error')
  const report = { generatedAt: new Date().toISOString(), windowDays, connection: { host: conn.host, port: conn.port, source: conn.source } }

  socket.connect()
  await waitForReady(socket)
  console.log(`session ready on ${conn.host}:${conn.port} (credentials from ${conn.source})`)

  tSection('identity (GetNet)')
  const net = await sendOne(socket, 'GetNet', [])
  if (net.ok) {
    const netData = net.resp.payloads.data.GetNet
    report.GetNet = netData
    console.log(`  panel: ${netData && netData.name} ${netData && netData.mac}`)
  } else {
    console.log('  GetNet failed: ' + net.error + ' (ERR|02 at this stage means rejected credentials)')
    report.GetNet = { ok: false, error: net.error }
  }

  if (runLog) {
    tSection('event log (GetLog)')
    const pull = await fetchLogPages(socket, { windowMs: windowDays * 86400000, paceMs: 120 })
    report.digest = pull.digest
    report.logPages = pull.pages
    report.logStoppedAt = pull.stoppedAt
    console.log(`  pulled ${pull.digest.pulled} entries in ${pull.pages} pages (${pull.stoppedAt})`)
    console.log(`  coverage: ${pull.digest.coverageDays} days`)
    const zones = Object.keys(pull.digest.perZone).sort((a, b) => a - b).join(', ')
    console.log(`  zones with events in the last ${windowDays} days: ${zones || 'none'}`)
    console.log(`  supervision losses in window: ${pull.digest.loss.length}`)
    for (const l of pull.digest.loss) {
      console.log(`    ${l.date} zone ${l.zone} ${l.message}`)
    }
    if (args['dump-log']) {
      report.logs = pull.logs
    }
  }

  for (const [flag, command] of [['events', 'GetEvents'], ['sensor', 'GetSensor'], ['zonetypes', 'GetZoneType']]) {
    const wanted = { events: runEvents, sensor: runSensor, zonetypes: runZoneTypes }[flag]
    if (!wanted) continue
    tSection(`${command}`)
    const res = await sendOne(socket, command, [0])
    const summary = summarizeRawCommand(command, res)
    report[command] = summary
    if (summary.fields) {
      console.log('  ' + Object.entries(summary.fields).map(([k, v]) => `${k}=${v}`).join(' '))
    } else {
      console.log('  ' + JSON.stringify(summary))
    }
    if (!socket.connection.status.isReady()) {
      socket.connect()
      await waitForReady(socket)
    } else {
      await sleep(400)
    }
  }

  try { socket.disconnect() } catch (_) {}
  const outPath = args.out || (existsSync('/data') ? '/data/panel-probe-report.json' : 'panel-probe-report.json')
  writeFileSync(outPath, JSON.stringify(report, null, 1))
  console.log(`report written to ${outPath}`)
  process.exit(0)
}

function tSection (name) {
  console.log(`\n[probe] ${name}`)
}

main().catch(e => {
  console.error('probe failed: ' + ((e && e.message) || e))
  process.exit(1)
})
