import IAlarmHaDiscovery from '../utils/mqtt-hadiscovery.js'
import { configHandler } from '../utils/config-handler.js'
import { Diagnostics } from '../utils/diagnostics.js'
import { Checks } from './helpers/assert.js'
import { testZones as zones, testDeviceInfo as deviceInfo } from './helpers/config.js'
import fs from 'fs'
import os from 'os'
import path from 'path'

/**
 * The discovery payloads are where this fork has broken itself before: every
 * change to entity naming shifted unique_id and silently dropped the user's
 * manual renames. These checks pin the identifiers down.
 */
export default async function () {
  const t = new Checks('discovery payloads')
  const config = configHandler.readHassOsOptions(new URL('../templates/hassos.options.json', import.meta.url).pathname)
  // that sample options file turns verbose on, which buries the results
  config.verbose = false
  const messages = (cfg, reset) => new IAlarmHaDiscovery(cfg, zones, reset, deviceInfo).createMessages()

  t.section('config defaults')
  t.check('diagnostics feature on by default', config.server.features.includes('diagnostics'), config.server.features)
  t.check('polling_diagnostics defaults to 60s', config.server.polling_diagnostics === 60000, config.server.polling_diagnostics)
  t.check('resetOnStart defaults to off', config.hadiscovery.resetOnStart === false, config.hadiscovery.resetOnStart)
  t.check('diagnostics topic comes from the template', config.topics.diagnostics === 'ialarm/alarm/diagnostics', config.topics.diagnostics)
  t.check('mqtt tls defaults to off', config.mqtt.tls === false, config.mqtt.tls)
  t.check('mqtt rejectUnauthorized defaults to true', config.mqtt.rejectUnauthorized === true, config.mqtt.rejectUnauthorized)
  t.check('diagnostics network details default to off', config.diagnostics.exposeNetworkInfo === false, config.diagnostics.exposeNetworkInfo)

  t.section('entities published')
  const on = messages(config, false)
  const diagTopics = [
    'homeassistant/sensor/ialarm/diagnostics/config',
    'homeassistant/sensor/ialarm/last_poll/config',
    'homeassistant/sensor/ialarm/connection_errors/config',
    'homeassistant/sensor/ialarm/panel_disconnections/config'
  ]
  diagTopics.forEach(topic => t.check(`publishes ${topic}`, on.some(m => m.topic === topic)))

  const diag = on.find(m => m.topic === diagTopics[0]).payload
  const lastPoll = on.find(m => m.topic === diagTopics[1]).payload
  const errors = on.find(m => m.topic === diagTopics[2]).payload

  t.check('health reads the diagnostics topic', diag.state_topic === 'ialarm/alarm/diagnostics', diag.state_topic)
  t.check('health carries the payload as attributes', diag.json_attributes_template === '{{ value_json | tojson }}')
  t.check('health sits on the alarm device', diag.device.identifiers === 'alarm_mqtt_AABBCCDDEEFF_ialarmv2', diag.device.identifiers)
  t.check('diagnostics have no availability block', diag.availability === undefined && lastPoll.availability === undefined)
  t.check('last poll is a timestamp', lastPoll.device_class === 'timestamp')
  t.check('last poll template survives a missing value',
    lastPoll.value_template === '{{ value_json.lastPollOkAt if value_json.lastPollOkAt is defined else none }}', lastPoll.value_template)
  t.check('counters are statistics-friendly', errors.state_class === 'total_increasing')

  t.section('identifiers are stable (renames depend on them)')
  // the hardcoded Italian room-name mapping was removed from cleanZoneName:
  // a zone whose whole cleaned name matched it (here "Bagno") now keeps its
  // own name in the unique_id. HA treats these as new entities on upgrade.
  const zoneFault = on.find(m => m.topic === 'homeassistant/binary_sensor/ialarm_zone_6/fault/config')
  t.check('zone fault unique_id unchanged', zoneFault && zoneFault.payload.unique_id === 'ialarm_bagno_fault_6_v12', zoneFault && zoneFault.payload.unique_id)
  const zoneId = on.find(m => m.topic === 'homeassistant/sensor/ialarm_zone_6/id/config')
  t.check('zone id entity_id unchanged', zoneId && zoneId.payload.default_entity_id === 'sensor.bagno_ialarm_id_zona', zoneId && zoneId.payload.default_entity_id)
  const panel = on.find(m => m.topic === 'homeassistant/alarm_control_panel/ialarm_1/config')
  t.check('alarm panel unique_id unchanged', panel && panel.payload.unique_id === 'alarm_mqtt_AABBCCDDEEFF_ialarmv2_unit', panel && panel.payload.unique_id)
  const uniqueIds = on.filter(m => m.payload && m.payload.unique_id).map(m => m.payload.unique_id)
  t.check('no duplicate unique_id', new Set(uniqueIds).size === uniqueIds.length)

  t.section('zone alarm sensor device class')
  const alarmPerimeter = on.find(m => m.topic === 'homeassistant/binary_sensor/ialarm_zone_1/alarm/config')
  const alarmMotion = on.find(m => m.topic === 'homeassistant/binary_sensor/ialarm_zone_6/alarm/config')
  t.check('perimeter zone alarm stays safety', alarmPerimeter && alarmPerimeter.payload.device_class === 'safety',
    alarmPerimeter && alarmPerimeter.payload.device_class)
  t.check('interna zone (typeId 3) alarm becomes motion', alarmMotion && alarmMotion.payload.device_class === 'motion',
    alarmMotion && alarmMotion.payload.device_class)
  const pirZones = [{ id: 9, name: 'PIR Corridoio', typeId: 2, type: 'Perimetrale' }]
  const pirMessages = new IAlarmHaDiscovery(config, pirZones, false, deviceInfo).createMessages()
  const pirAlarm = pirMessages.find(m => m.topic === 'homeassistant/binary_sensor/ialarm_zone_9/alarm/config')
  t.check('PIR-named zone alarm becomes motion even as perimetrale', pirAlarm && pirAlarm.payload.device_class === 'motion',
    pirAlarm && pirAlarm.payload.device_class)
  t.check('motion override keeps the unique_id stable', pirAlarm && pirAlarm.payload.unique_id === 'ialarm_pircorridoio_alarm_9_v12',
    pirAlarm && pirAlarm.payload.unique_id)
  const aspirZones = [{ id: 10, name: 'Aspiratore Centrale', typeId: 2, type: 'Perimetrale' }]
  const aspirMessages = new IAlarmHaDiscovery(config, aspirZones, false, deviceInfo).createMessages()
  const aspirAlarm = aspirMessages.find(m => m.topic === 'homeassistant/binary_sensor/ialarm_zone_10/alarm/config')
  t.check('aspiratore does not become motion', aspirAlarm && aspirAlarm.payload.device_class === 'safety',
    aspirAlarm && aspirAlarm.payload.device_class)

  t.section('reset and feature flag')
  const reset = messages(config, true)
  diagTopics.forEach(topic => {
    const m = reset.find(x => x.topic === topic)
    t.check(`reset clears ${topic.split('/').slice(-2)[0]}`, m && m.payload === '')
  })
  const off = JSON.parse(JSON.stringify(config))
  off.server.features = off.server.features.filter(f => f !== 'diagnostics')
  const without = messages(off, false)
  t.check('feature off removes exactly the four sensors', without.length === on.length - 4, { off: without.length, on: on.length })

  t.section('diagnostics payload')
  const d = new Diagnostics(config)
  let payload = d.payload()
  t.check('starts offline', payload.health === 'offline', payload.health)
  t.check('no lastPollOkAt before the first read', !('lastPollOkAt' in JSON.parse(JSON.stringify(payload))))
  t.check('no credentials in the payload', !JSON.stringify(payload).includes(config.server.password))
  t.check('no internal host:port in the payload by default', !('panelHost' in payload) && !('mqttBroker' in payload), payload)

  // the host:port pairs are published only on explicit opt-in
  const exposed = new Diagnostics({ ...config, diagnostics: { exposeNetworkInfo: true } })
  const exposedPayload = exposed.payload()
  t.check('host:port published on opt-in',
    exposedPayload.panelHost === `${config.server.host}:${config.server.port}` && exposedPayload.mqttBroker === `${config.mqtt.host}:${config.mqtt.port}`,
    exposedPayload)

  d.onPanelConnected()
  d.onError(new Error('boom'))
  d.onPanelDisconnected()
  d.setZonesLoaded(18)
  d.onPollAttempt()
  d.onPollSuccess()
  d.onReconnectScheduled(5000)
  payload = d.payload()
  t.check('counts errors', payload.errorCount === 1, payload.errorCount)
  t.check('counts connections and disconnections', payload.connections === 1 && payload.disconnections === 1)
  t.check('records a successful read', payload.pollOkCount === 1 && typeof payload.lastPollOkAt === 'string')
  t.check('records the queued reconnection', payload.reconnectAttempts === 1 && typeof payload.nextReconnectAt === 'string', payload.nextReconnectAt)
  t.check('timestamps are ISO8601 with a zone', /Z$/.test(payload.lastUpdated))

  t.section('hassos options merge (the add-on path)')
  // the add-on starts the bridge with --hassos /data/options.json: keys the
  // add-on schema declares must survive readHassOsOptions, not be replaced by
  // initDefaults. A temp options file pins that for the new options.
  const sample = JSON.parse(fs.readFileSync(new URL('../templates/hassos.options.json', import.meta.url), 'utf8'))
  const withNewOptions = {
    ...sample,
    mqtt: { ...sample.mqtt, tls: true },
    diagnostics: { exposeNetworkInfo: true }
  }
  const tmpOptions = path.join(os.tmpdir(), `ialarm-mqtt-test-options-${process.pid}.json`)
  fs.writeFileSync(tmpOptions, JSON.stringify(withNewOptions))
  try {
    const merged = configHandler.readHassOsOptions(tmpOptions)
    t.check('mqtt.tls from the add-on options survives the merge', merged.mqtt.tls === true, merged.mqtt.tls)
    t.check('mqtt.rejectUnauthorized defaults when the option omits it', merged.mqtt.rejectUnauthorized === true, merged.mqtt.rejectUnauthorized)
    t.check('diagnostics.exposeNetworkInfo from the add-on options survives the merge',
      merged.diagnostics.exposeNetworkInfo === true, merged.diagnostics)
  } finally {
    fs.unlinkSync(tmpOptions)
  }

  return t.result()
}
