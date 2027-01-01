import { Checks, wait } from './helpers/assert.js'
import { startBroker } from './helpers/broker.js'

/**
 * The status polling has to pause while a command is in flight (a conservative
 * design: docs/panel-protocol-notes.md observed the panel accepting multiple
 * simultaneous sessions, but the bridge keeps one socket for all messages) —
 * and resume afterwards. It is the command's answer that resumes it, so a
 * lost command needs a watchdog.
 *
 * Driven through a fake "ialarm" module so the real index.js runs without a
 * panel; the loader is installed by run.js before anything imports it.
 */
export default async function () {
  const t = new Checks('polling suspended by commands')

  const { ialarmMqtt } = await import('../index.js')
  const fake = await import('ialarm')
  if (!fake.__test) {
    t.check('the fake panel is installed (run through `npm test`)', false)
    return t.result()
  }

  const { testConfig } = await import('./helpers/config.js')
  const broker = await startBroker()
  const config = testConfig(broker.port)
  const commandTopic = config.topics.alarm.command.replace('${areaId}', '1')

  ialarmMqtt(config)
  await wait(1200)

  t.section('panel connected')
  fake.__test.resetCounters()
  fake.__test.connect()
  await wait(300)
  fake.__test.netAndZones()
  await wait(1500)
  t.check('the status polling runs', fake.__test.counters().fetch > 2, fake.__test.counters())

  t.section('while a command is in flight')
  broker.publish(commandTopic, 'armed_away')
  // let the command land before counting: the polling ticks every 300ms and a
  // tick can slip through in the milliseconds the command spends on MQTT
  await wait(600)
  fake.__test.resetCounters()
  const diagnosticsBefore = broker.topics('/alarm/diagnostics').length
  await wait(14000)
  t.check('the polling is actually suspended', fake.__test.counters().fetch === 0, fake.__test.counters())
  t.check('service timers keep running', broker.topics('/alarm/diagnostics').length > diagnosticsBefore,
    { before: diagnosticsBefore, after: broker.topics('/alarm/diagnostics').length })

  t.section('command answered')
  fake.__test.resetCounters()
  fake.__test.commandResponse()
  await wait(1500)
  t.check('the answer resumes the polling', fake.__test.counters().fetch > 2, fake.__test.counters())

  t.section('command never answered')
  broker.publish(commandTopic, 'armed_away')
  await wait(2000)
  fake.__test.resetCounters()
  await wait(3000)
  t.check('without an answer the polling stays down', fake.__test.counters().fetch === 0, fake.__test.counters())

  console.log('  -- waiting out the 30s watchdog...')
  await wait(30000)
  fake.__test.resetCounters()
  await wait(1500)
  t.check('the watchdog brings the polling back', fake.__test.counters().fetch > 2, fake.__test.counters())

  t.section('command topics accept three-digit zone numbers')
  // the panel supports 128 zones; the topic regexes used to stop at two digits
  const bypassTopic100 = config.topics.alarm.bypass.replace('${zoneId}', '100')
  fake.__test.resetCounters()
  broker.publish(bypassTopic100, 'ON')
  await wait(800)
  t.check('bypass on zone 100 reaches the panel', fake.__test.counters().commands.includes('SetByWay'), fake.__test.counters())
  fake.__test.resetCounters()
  broker.publish(bypassTopic100, 'not-a-command')
  await wait(800)
  t.check('an invalid bypass payload is ignored', !fake.__test.counters().commands.includes('SetByWay'), fake.__test.counters())

  t.section('invalid zone and area numbers are rejected')
  // "0" is a truthy string: it used to pass the !zoneNumber check and reach
  // the panel as index -1. Validation is numeric now, 1-based.
  const bypassTopic0 = config.topics.alarm.bypass.replace('${zoneId}', '0')
  fake.__test.resetCounters()
  broker.publish(bypassTopic0, 'ON')
  await wait(800)
  t.check('bypass on zone 0 is rejected', !fake.__test.counters().commands.includes('SetByWay'), fake.__test.counters())
  const bypassTopic129 = config.topics.alarm.bypass.replace('${zoneId}', '129')
  fake.__test.resetCounters()
  broker.publish(bypassTopic129, 'ON')
  await wait(800)
  t.check('bypass on zone 129 (over the 128 max) is rejected', !fake.__test.counters().commands.includes('SetByWay'), fake.__test.counters())
  const commandTopic0 = config.topics.alarm.command.replace('${areaId}', '0')
  fake.__test.resetCounters()
  broker.publish(commandTopic0, 'armed_away')
  await wait(800)
  t.check('an arm command for area 0 is rejected',
    !fake.__test.counters().commands.some(c => c.includes('SetAlarmStatus') || c.includes('SetArea')),
    fake.__test.counters())

  t.section('push events')
  broker.clear()
  fake.__test.pushEvent({ zone: 6, content: 'Test evento' })
  await wait(800)
  t.check('a push event with a zone is published', broker.topics('/alarm/event').length > 0, broker.topics('/alarm/event'))
  // the cache is a filtered array: looking the zone up by index loses the name
  // whenever zone ids and positions do not line up
  const eventPayload = broker.payloadOf(config.topics.alarm.event)
  t.check('the event carries the zone name from the cache',
    eventPayload && JSON.parse(eventPayload).name === 'Bagno', eventPayload)
  broker.clear()
  fake.__test.pushEvent(undefined)
  await wait(800)
  // poll ticks also publish configStatus (with message OK): only a crash in
  // the push handler would surface as an error message here
  const pushErrors = broker.messages.filter(m =>
    m.topic.endsWith('/alarm/configStatus') && m.payload.includes('Cannot read'))
  t.check('an empty push event is skipped without error', pushErrors.length === 0, pushErrors.map(e => e.payload))

  broker.clear()
  // system events carry zone 0 (e.g. Tamper, cid Dismantled): they are real
  // events and must be published, with no bogus "(zone 0)" in the description
  fake.__test.pushEvent({ zone: 0, cid: 'Dismantled', content: 'Tamper', zoneName: '' })
  await wait(800)
  const tamperPayload = broker.payloadOf(config.topics.alarm.event)
  t.check('a push event with zone 0 is published', broker.topics('/alarm/event').length > 0, broker.topics('/alarm/event'))
  const tamper = tamperPayload && JSON.parse(tamperPayload)
  t.check('the zone 0 event keeps its cid and a clean description',
    tamper && tamper.cid === 'Dismantled' && tamper.description === 'Tamper', tamperPayload)

  t.section('config switch acks')
  // the ack used to carry only the switch keys: the connection binary sensor
  // reads connectionStatus off the same topic and its templates errored out
  // on every switch flip
  broker.clear()
  broker.publish(config.topics.alarm.resetCache, 'ON')
  await wait(1000)
  const acks = broker.messages.filter(m => m.topic === config.topics.alarm.configStatus)
  t.check('every configStatus message carries the connection status',
    acks.length > 0 && acks.every(a => JSON.parse(a.payload).connectionStatus !== undefined),
    acks.map(a => a.payload.slice(0, 100)))

  // same as the reconnection suite: the bridge is still running, so the broker
  // stays up and this process exits instead
  return t.result()
}
