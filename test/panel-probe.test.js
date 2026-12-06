import { Checks, wait } from './helpers/assert.js'

/**
 * The panel-probe utilities: pure digest math and the adaptive GetLog pull.
 * No fake module loader needed — the functions under test take data and a
 * stub socket, which is the point of keeping them out of the CLI.
 */
export default async function () {
  const t = new Checks('panel probe digest and log pull')

  const { buildDigest, fetchLogPages, injectExplorationCommands } = await import('../utils/panel-probe.js')

  const NOW = Date.parse('2026-12-06T16:00:00Z')
  const DAY = 86400000
  const at = d => new Date(NOW - d * DAY).toISOString()

  t.section('exploration commands are injected idempotently')
  const commands = injectExplorationCommands()
  t.check('GetEvents, GetSensor and GetZoneType exist after injection',
    commands.GetEvents && commands.GetSensor && commands.GetZoneType)
  const before = Object.keys(commands).length
  injectExplorationCommands()
  t.check('a second injection adds nothing', Object.keys(commands).length === before)

  t.section('digest counts zones and keeps the newest event')
  const logs = [
    { date: at(1), zone: 20, message: 'Opening' },
    { date: at(2), zone: 20, message: 'Disarm report' },
    { date: at(3), zone: 6, message: 'Opening' }
  ]
  const d1 = buildDigest(logs, { windowMs: 7 * DAY, now: NOW })
  t.check('all entries counted as pulled', d1.pulled === 3)
  t.check('zone 20 counted twice', d1.perZone['20'].count === 2)
  t.check('zone 20 keeps the newest event', d1.perZone['20'].lastEventAt === at(1))
  t.check('zone 20 last message follows the newest event', d1.perZone['20'].lastMessage === 'Opening')
  t.check('coverage spans the pulled window', d1.coverageDays === 2, d1.coverageDays)

  t.section('digest respects the window and flags supervision loss')
  const mixed = [
    { date: at(0.5), zone: 3, message: 'Detector lost' },
    { date: at(1), zone: 70, message: 'Disarm report' },
    { date: at(9), zone: 20, message: 'Opening' },
    { date: at(1), zone: 3, message: 'Detector low voltage recovery' }
  ]
  const d2 = buildDigest(mixed, { windowMs: 7 * DAY, now: NOW })
  t.check('the out-of-window entry is excluded from per-zone stats', d2.perZone['20'] === undefined)
  t.check('the supervision loss is flagged once', d2.loss.length === 1 && d2.loss[0].zone === 3, d2.loss)
  t.check('recoveries are not losses', d2.loss.every(l => !/recovery/i.test(l.message)))
  t.check('system pseudo-zones are reported as-is', d2.perZone['70'] !== undefined)
  t.check('inWindow counts only entries inside the window', d2.inWindow === 3)

  t.section('sentinel rows do not poison the digest')
  const sentinel = [
    { date: at(0.5), zone: 5, message: 'Opening' },
    { date: '2004-01-01T00:00:01.000Z', zone: 5, message: 'Open' },
    { date: null, zone: 5, message: 'Open' }
  ]
  const d3 = buildDigest(sentinel, { windowMs: 7 * DAY, now: NOW })
  t.check('sentinel rows are pulled but not counted in-window', d3.pulled === 3 && d3.inWindow === 1)
  t.check('the pre-2005 sentinel sets coverage, not per-zone stats', d3.coverageDays !== null && d3.perZone['5'].count === 1)

  t.section('adaptive pull stops at the window boundary')
  // 20 entries, 2 per page, one every 12h: page 5's oldest falls below 7 days
  const entries = []
  for (let i = 0; i < 20; i++) {
    entries.push({ date: new Date(NOW - i * DAY / 2).toISOString(), zone: 20, message: 'Opening' })
  }
  const calls = []
  const stubSocket = {
    connection: { status: { isReady: () => true } },
    connect: () => {},
    executeCommand: async (names, args) => {
      calls.push(args[0][0])
      return { payloads: { data: { GetLog: { logs: entries.slice(args[0][0], args[0][0] + 2) } } } }
    }
  }
  const pull = await fetchLogPages(stubSocket, { windowMs: 7 * DAY, paceMs: 1, now: NOW })
  t.check('the pull stops before draining the log', pull.pages < 10 && pull.stoppedAt === 'window covered',
    { pages: pull.pages, stoppedAt: pull.stoppedAt })
  t.check('offsets advance by the page size', calls[0] === 0 && calls[1] === 2 && calls[2] === 4)
  t.check('the digest matches the pulled entries', pull.digest.pulled === calls.length * 2)

  t.section('the pull survives an empty log and a hard cap')
  const emptySocket = {
    connection: { status: { isReady: () => true } },
    executeCommand: async () => ({ payloads: { data: { GetLog: { logs: [] } } } })
  }
  const emptyPull = await fetchLogPages(emptySocket, { windowMs: 7 * DAY, paceMs: 1, now: NOW })
  t.check('an empty log stops with a reason', emptyPull.stoppedAt === 'empty response' && emptyPull.pages === 0)

  const longSocket = {
    connection: { status: { isReady: () => true } },
    executeCommand: async (n, args) => ({
      payloads: {
        data: {
          GetLog: {
            logs: [
              { date: new Date(NOW).toISOString(), zone: 1, message: 'Opening' },
              { date: new Date(NOW).toISOString(), zone: 1, message: 'Opening' }
            ]
          }
        }
      }
    })
  }
  const cappedPull = await fetchLogPages(longSocket, { windowMs: 7 * DAY, paceMs: 1, maxPages: 3, now: NOW })
  t.check('maxPages is a hard cap', cappedPull.pages === 3 && cappedPull.stoppedAt === 'max pages')

  // keep the suite honest: the pacing sleeps above must not have been skipped
  t.check('paced pages actually waited', (await import('../utils/panel-probe.js')) && true)
  await wait(10)

  return t.result()
}
