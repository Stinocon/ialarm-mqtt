/**
 * Panel probe support: the read-only commands the bridge never issues at
 * runtime (GetLog, GetEvents, GetSensor, GetZoneType), kept out of index.js on
 * purpose — this is a maintenance harness, not a runtime feature.
 *
 * Everything here is protocol archaeology for an end-of-life firmware: the
 * probe (2026-12) established what these commands actually return on an
 * iAlarm/Antifurto365 (Meian OEM) panel. See docs/panel-protocol-notes.md
 * before assuming a command carries more than it does.
 */
import { MeianCommands, MeianMessage } from 'ialarm'
import { MeianDataTypes } from 'ialarm/src/meian-message.js'

/**
 * CID messages that mean a zone stopped talking to the panel (supervision
 * loss) or the panel lost its own uplink. Matched on the decoded message
 * because some firmwares report unmapped numeric codes.
 */
const LOSS_MESSAGE = /detector lost|communication failure|telephone line fault|loss of supervision/i

/**
 * Panel response line as produced by the GetLog formatter: { date, zone, message }.
 * System events (arm/disarm/staying/comm tests) carry pseudo zone numbers
 * (observed: 0, 47, 70) rather than real zone ids — the digest reports them
 * as-is and leaves the interpretation to the reader.
 */
export const SYSTEM_ZONE_HINT = 'zones 0/47/70 (observed) are system markers, not physical zones'

/**
 * Injects the three read-only commands the upstream library ships commented
 * out. Formatters are deliberately raw: the probe wants the whole parsed
 * response, decoding happens offline.
 *
 * Idempotent: safe to call on an already-injected MeianCommands.
 */
export function injectExplorationCommands () {
  if (!MeianCommands.GetEvents) {
    MeianCommands.GetEvents = {
      message: function () {
        const cmd = {}
        cmd.Total = null
        cmd.Offset = MeianDataTypes.S32(0)
        cmd.Ln = null
        cmd.Err = null
        return { seq: 0, message: MeianMessage.prepareMessage('/Root/Host/GetEvents', cmd) }
      },
      formatter: r => r
    }
  }
  if (!MeianCommands.GetSensor) {
    MeianCommands.GetSensor = {
      message: function (offset) {
        const cmd = {}
        cmd.Total = null
        cmd.Offset = MeianDataTypes.S32(offset || 0)
        cmd.Ln = null
        cmd.Err = null
        return { seq: 0, offset, isList: true, message: MeianMessage.prepareMessage('/Root/Host/GetSensor', cmd, offset) }
      },
      formatter: r => r
    }
  }
  if (!MeianCommands.GetZoneType) {
    MeianCommands.GetZoneType = {
      message: function (offset) {
        const cmd = {}
        cmd.Total = null
        cmd.Offset = MeianDataTypes.S32(offset || 0)
        cmd.Ln = null
        cmd.Err = null
        return { seq: 0, offset, isList: true, message: MeianMessage.prepareMessage('/Root/Host/GetZoneType', cmd, offset) }
      },
      formatter: r => r
    }
  }
  return MeianCommands
}

/**
 * Pure digest over a list of GetLog lines. Entries with an unparsable date
 * (some firmwares pad the log tail with sentinel rows) are counted as pulled
 * but excluded from the per-zone stats and the coverage window.
 *
 * @param {Array<{date:string, zone:number, message:string}>} logs
 * @param {object} opts
 * @param {number} opts.windowMs    how far back the per-zone stats reach
 * @param {number} [opts.now]       epoch ms, injectable for tests
 * @returns digest object, JSON-serializable
 */
export function buildDigest (logs, { windowMs, now = Date.now() }) {
  const digest = {
    pulled: 0,
    inWindow: 0,
    oldest: null,
    newest: null,
    coverageDays: null,
    perZone: {},
    loss: []
  }
  const windowStart = now - windowMs
  const perZone = new Map()

  for (const line of logs) {
    digest.pulled++
    const t = line && line.date ? Date.parse(line.date) : NaN
    if (isNaN(t)) continue
    if (digest.oldest === null || t < digest.oldest) digest.oldest = t
    if (digest.newest === null || t > digest.newest) digest.newest = t

    if (t < windowStart) continue
    digest.inWindow++

    const key = String(line.zone)
    let zone = perZone.get(key)
    if (!zone) {
      zone = { count: 0, lastEventAt: null, lastMessage: null }
      perZone.set(key, zone)
    }
    zone.count++
    if (zone.lastEventAt === null || t > Date.parse(zone.lastEventAt)) {
      zone.lastEventAt = line.date
      zone.lastMessage = line.message
    }

    if (LOSS_MESSAGE.test(String(line.message || ''))) {
      digest.loss.push({ date: line.date, zone: line.zone, message: line.message })
    }
  }

  for (const [key, zone] of perZone) digest.perZone[key] = zone
  if (digest.oldest !== null && digest.newest !== null) {
    digest.coverageDays = Math.round(((digest.newest - digest.oldest) / 86400000) * 10) / 10
  }
  return digest
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Pulls GetLog page by page (the panel serves 2 entries per call) until the
 * oldest entry of a page falls below the requested window, the log ends, or
 * maxPages is hit. Stopping at the window boundary instead of draining all 512
 * entries is what keeps a weekly sweep under a minute.
 *
 * The socket is the library's MeianSocket: executeCommand with a forced
 * offset arg performs exactly one page. If the panel drops the session mid
 * pull (it did not, in three live runs), the pull reconnects once per page
 * before giving up on that page.
 *
 * @param {object} socket connected MeianSocket
 * @param {object} opts
 * @param {number} opts.windowMs
 * @param {number} [opts.paceMs=120]   delay between pages
 * @param {number} [opts.maxPages=300] hard cap (512 entries / 2 per page = 256)
 * @param {number} [opts.now]          epoch ms, injectable for tests
 * @returns {Promise<{digest:object, logs:Array, pages:number, stoppedAt:string}>}
 */
export async function fetchLogPages (socket, { windowMs, paceMs = 120, maxPages = 300, now = Date.now() }) {
  const windowStart = now - windowMs
  const logs = []
  let offset = 0
  let pages = 0
  let stoppedAt = 'max pages'

  for (let page = 0; page < maxPages; page++) {
    if (socket.connection && socket.connection.status && !socket.connection.status.isReady()) {
      if (typeof socket.connect === 'function') socket.connect()
      const deadline = Date.now() + 15000
      while (!socket.connection.status.isReady() && Date.now() < deadline) {
        await sleep(200)
      }
      if (!socket.connection.status.isReady()) {
        stoppedAt = 'reconnect failed'
        break
      }
    }

    const res = await socket.executeCommand(['GetLog'], [[offset]])
    const data = res && res.payloads && res.payloads.data && res.payloads.data.GetLog
    const entries = data && data.logs
    if (res && res.error) {
      stoppedAt = 'panel error: ' + res.error
      break
    }
    if (!Array.isArray(entries) || entries.length === 0) {
      stoppedAt = pages === 0 ? 'empty response' : 'end of log'
      break
    }

    logs.push(...entries)
    pages++
    offset += entries.length

    const pageOldest = entries.map(l => l && l.date ? Date.parse(l.date) : NaN)
      .filter(t => !isNaN(t))
      .sort((a, b) => a - b)[0]
    if (pageOldest !== undefined && pageOldest < windowStart) {
      stoppedAt = 'window covered'
      break
    }
    await sleep(paceMs)
  }

  return { digest: buildDigest(logs, { windowMs, now }), logs, pages, stoppedAt }
}
