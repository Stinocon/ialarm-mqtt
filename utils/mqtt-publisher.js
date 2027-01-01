import { MeianConnection, MeianLogger } from 'ialarm'
import IAlarmHaDiscovery from './mqtt-hadiscovery.js'
import { configHandler } from './config-handler.js'
import mqtt from 'mqtt'
import fs from 'fs'
import { MessageCompare } from './message-compare.js'

export const MqttPublisher = function (config) {
  const logger = MeianLogger(config.verbose ? 'debug' : 'info')

  let client
  let intentionalClose = false

  // Discovery guard to prevent duplicate HA discovery publications across restarts or quick re-triggers
  let discoveryInProgress = false
  let lastDiscoveryCompletedAt = 0
  const DISCOVERY_COOLDOWN_MS = 15000

  const _cache = {
    data: {},
    enabled: config.mqtt.cache !== undefined,
    time: (function () {
      const expr = config.mqtt.cache
      if (expr) {
        let molt = 0

        if (expr.endsWith('s')) {
          molt = 1000
        } else if (expr.endsWith('m')) {
          molt = 60000
        } else if (expr.endsWith('h')) {
          molt = 60000 * 60
        } else if (expr.endsWith('d')) {
          molt = 60000 * 60 * 24
        } else {
          logger.info('Using default cache: 5m')
          // default 5 min
          return 5 * 60000
        }
        return expr.substring(0, expr.length - 1) * molt
      }
      return 0
    }())
  }

  const _resetCache = function (topic) {
    if (topic) {
      // the topic may never have been published (and so never cached)
      if (_cache.data[topic]) {
        _cache.data[topic].lastChecked = 0
      }
    } else if (_cache.data) {
      for (const key in _cache.data) {
        const item = _cache.data[key]
        if (item) {
          item.lastChecked = 0
        }
      }
    } else {
      _cache.data = {}
    }
  }

  this.resetCache = _resetCache

  const _decodeStatus = function (status) {
    try {
      const currentStatus = status.toLowerCase()
      const values = config.payloads.alarmDecoder
      if (values && currentStatus) {
        for (const key in values) {
          if (Object.prototype.hasOwnProperty.call(values, key)) {
            const item = values[key]
            if (Array.isArray(item)) {
              for (let index = 0; index < item.length; index++) {
                const element = item[index]
                if (element.toLowerCase() === currentStatus) {
                  return key
                }
              }
            } else {
              if (item.toLowerCase() === currentStatus) {
                return key
              }
            }
          }
        }
      }
    } catch (error) {
      logger.error(`error decoding status: ${error && error.message} on ${JSON.stringify(status)}`)
    }
    return status
  }

  const _publishAndLog = function (topic, data, options) {
    _publish(topic, data, options, true)
  }

  const _cacheExpireDate = function (date) {
    return new Date(date.getTime() + _cache.time)
  }

  const getMessageDiffs = function (topic, obj2) {
    // HA config topic
    if (topic.endsWith('/config')) {
      // needs republishing
      return ['config']
    }

    // cache empty or expired
    const expired = !_cache.enabled ||
      !_cache.data[topic] ||
      !_cache.data[topic].lastChecked ||
      // cache expired
      new Date() > _cacheExpireDate(_cache.data[topic].lastChecked)
    if (expired) {
      // needs republishing
      return ['expired']
    }

    // deep check
    const obj1 = _cache.data[topic].payload
    return MessageCompare(obj1, obj2)
  }

  const _publish = function (topic, data, options, verboseLog) {
    const differences = getMessageDiffs(topic, data)

    let dataLog
    if (verboseLog) {
      if (data) {
        if (config.verbose) {
          dataLog = JSON.stringify(data)
        } else if (typeof data === 'string') {
          dataLog = data
        } else if (Array.isArray(data)) {
          dataLog = 'Array of ' + data.length + ' elements'
        } else {
          dataLog = 'Object with ' + Object.keys(data).length + ' keys'
        }
      } else {
        dataLog = data
      }
    }

    if (!differences || differences.length <= 0) {
      // if (verboseLog) {
      //   const expire = _cache.data[topic] ? _cacheExpireDate(_cache.data[topic] && _cache.data[topic].lastChecked) : 0
      //   logger.debug(`Ignored ${topic} (expire ${expire}): same data as previous message - ${JSON.stringify(data)}`)
      // }
      return
    }

    if (client) {
      options = options || {}
      // an explicit retain (the discovery configs need it to survive a broker
      // restart) wins over the global mqtt.retain setting
      options.retain = options.retain !== undefined ? options.retain : (config.mqtt.retain || false)

      let payload = data
      if (typeof data !== 'string') {
        payload = JSON.stringify(data)
      }
      client.publish(topic, payload, options)
      // cache the original data, ignoring config
      if (!topic.endsWith('/config')) {
        _cache.data[topic] = { payload: data, lastChecked: (data && data.lastChecked) || new Date() }
        const expire = _cacheExpireDate(_cache.data[topic].lastChecked)
        logger.debug(`Caching ${topic} until ${expire}`)
      }

      logger.info(`sending topic '${topic}' (changed: ${JSON.stringify(differences)}): ${dataLog}`)
    } else {
      logger.error(topic + ' - error publishing...not connected')
    }
  }

  this.connectAndSubscribe = function (alarmCommands, onConnected, onDisconnected) {
    const self = this
    // publishConnectionStatus owns this topic's payload shape: the connection
    // binary sensor reads connectionStatus off the same topic, so an ack
    // without it makes the Home Assistant templates error out on every switch
    // flip. The cache reset guarantees the ack goes out even when the payload
    // is identical to the previous one.
    const ackConfigSwitch = function () {
      _resetCache(config.topics.alarm.configStatus)
      self.publishConnectionStatus(!MeianConnection.status.isDisconnected(), 'OK')
    }
    const clientId = config.mqtt.clientId || 'ialarm-mqtt-' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15)
    // TLS is opt-in (config.mqtt.tls): the historical default is plaintext
    // mqtt://, which sends the broker credentials in the clear.
    // rejectUnauthorized defaults to true; disable it only for a broker whose
    // self-signed certificate you cannot install as a CA (config.mqtt.ca).
    const protocol = config.mqtt.tls ? 'mqtts' : 'mqtt'
    const brokerUrl = `${protocol}://${config.mqtt.host}:${config.mqtt.port}`
    logger.info(`MQTT connecting to broker ${brokerUrl} with clientId ${clientId}`)
    const connectOptions = {
      username: config.mqtt.username,
      password: config.mqtt.password,
      clientId,
      // the will has to carry the same retain as the online message it replaces:
      // a non-retained "offline" leaves a retained "online" stuck on the broker
      // when the bridge dies uncleanly, and the panel looks up forever
      will: { topic: config.topics.availability, payload: config.payloads.alarmNotvailable, retain: config.mqtt.retain || false }
    }
    if (config.mqtt.tls) {
      connectOptions.rejectUnauthorized = config.mqtt.rejectUnauthorized !== false
      if (config.mqtt.ca) {
        connectOptions.ca = fs.readFileSync(config.mqtt.ca)
      }
    }
    client = mqtt.connect(brokerUrl, connectOptions)

    client.on('connect', function () {
      logger.info(`MQTT connected to broker ${brokerUrl} with clientId ${clientId}`)
      const topicsToSubscribe = [
        config.topics.alarm.discovery,
        config.topics.alarm.resetCache
      ]
      // arm/disarm/cancel
      if (configHandler.isFeatureEnabled(config, 'armDisarm')) {
        topicsToSubscribe.push(getAreaTopic(config.topics.alarm.command, '+'))
      }
      // bypass
      if (configHandler.isFeatureEnabled(config, 'bypass')) {
        topicsToSubscribe.push(getZoneTopic(config.topics.alarm.bypass, '+'))
      }

      if (topicsToSubscribe.length > 0) {
        logger.info(`subscribing to ${JSON.stringify(topicsToSubscribe)}`)
        client.subscribe(topicsToSubscribe, function (err) {
          if (err) {
            logger.error('Error subscribing' + err.toString())
          }
          _resetCache()
        })
      } else {
        logger.info('No topic to subscribe to')
      }

      onConnected()
    })

    client.on('message', function (topic, message) {
      let command
      try {
        command = message.toString()
      } catch (error) {
        command = message
      }
      logger.info("received topic '" + topic + "' : ", command)

      if (topic === config.topics.alarm.discovery) { // any payload
        logger.info('Requested new HA discovery...')
        if (alarmCommands.discovery && command) {
          const on = command && (command.toLowerCase() === 'on' || command === 1 || command === 'true' || command === true)
          // asking over MQTT (the "Discovery Reset" switch) is the explicit
          // request to clear the configs first
          alarmCommands.discovery(on, true)
        }
        ackConfigSwitch()
      } else if (topic === config.topics.alarm.resetCache) { // any payload
        if (alarmCommands.resetCache) {
          alarmCommands.resetCache()
        }
        ackConfigSwitch()
      } else {
        // arm/disarm topic
        const armRegex = new RegExp(config.topics.alarm.command
          .replace('/', '/')
          /* eslint-disable-next-line no-template-curly-in-string */
          .replace('${areaId}', '(\\d{1,3})'), 'gm')
        const armMatch = armRegex.exec(topic)
        if (armMatch) {
          const numArea = armMatch[1]
          logger.info('Alarm arm/disarm/cancel: area ' + numArea + ' (' + command + ')')
          const ialarmCommand = _decodeStatus(command)
          if (alarmCommands.armDisarm) {
            alarmCommands.armDisarm(ialarmCommand, numArea)
            logger.info('Executed: ' + ialarmCommand + ' (' + command + ')')
            return
          }
        }

        // bypass topic
        // "ialarm\/alarm\/zone\/(\\d{1,3})\/bypass"
        const topicRegex = new RegExp(config.topics.alarm.bypass
          .replace('/', '/')
          /* eslint-disable-next-line no-template-curly-in-string */
          .replace('${zoneId}', '(\\d{1,3})'), 'gm')
        const match = topicRegex.exec(topic)
        if (match) {
          const zoneNumber = match[1]
          logger.info('Alarm bypass: zone ' + zoneNumber + ' (' + command + ')')

          const accepted = ['1', '0', 'true', 'false', 'on', 'off']
          let knownCommand = false
          for (let index = 0; index < accepted.length; index++) {
            const cmd = accepted[index]
            if (cmd === command.toLowerCase()) {
              knownCommand = true
              break
            }
          }
          if (!knownCommand) {
            logger.error(
              'Alarm bypass zone ' +
              zoneNumber +
              ' ignored invalid command: ' +
              command
            )
            return
          }
          const bypass =
            command === '1' ||
            command.toLowerCase() === 'true' ||
            command.toLowerCase() === 'on'
          if (bypass) {
            logger.info('Alarm bypass zone ' + zoneNumber)
          } else {
            logger.info('Alarm bypass removed from zone ' + zoneNumber)
          }
          if (alarmCommands.bypassZone) {
            alarmCommands.bypassZone(zoneNumber, bypass)
          }
        }
      }
    })

    // 'error' also fires for non-fatal problems (a malformed packet, a failed
    // publish): it must not tear down the bridge. The connection state is
    // carried by 'close', which is where the disconnect callback belongs.
    client.on('error', function (err) {
      logger.error(`MQTT broker error: ${err && err.message}`)
    })

    client.on('close', function () {
      if (intentionalClose) {
        return
      }
      logger.warn('MQTT connection to the broker lost')
      if (onDisconnected) {
        onDisconnected()
      }
    })
  }

  /**
   * Close the MQTT connection on purpose (graceful shutdown). The 'close'
   * handler ignores intentional closes, so this never triggers onDisconnected.
   */
  this.disconnect = function () {
    if (client) {
      intentionalClose = true
      client.end()
      client = undefined
    }
  }

  function getSensorTopic (zoneId) {
    return getZoneTopic(config.topics.sensors.zone.state, zoneId)
  }

  function getZoneTopic (topic, zoneId) {
    // eslint-disable-next-line no-template-curly-in-string
    return topic && topic.replace('${zoneId}', zoneId)
  }

  function getAreaTopic (topic, areaId) {
    // eslint-disable-next-line no-template-curly-in-string
    return topic && topic.replace('${areaId}', areaId)
  }

  this.publishStateSensor = function (zones) {
    if (!zones) {
      logger.info('No zone found to publish')
      return
    }

    if (!config.topics.sensors) {
      // don't publish sensors
      logger.warn("config file has no 'config.topics.sensors' configured. Skipping.")
      return
    }

    const configuredZones = zones.length

    // one payload with all sensors data (sensors attrs)
    if (!config.topics.sensors.topicType || config.topics.sensors.topicType === 'state') {
      // legacy state: array of zones
      _publishAndLog(config.topics.sensors.state, zones)
    }

    // multiple payload with single sensor data based on zone.id to avoid misplaced index
    if (config.hadiscovery) {
      for (let i = 0; i < configuredZones; i++) {
        const zone = zones[i]
        // full zone status (only if changed)
        this.publishSensor(zone)
      }
    }

    // publishing also as object based on zone.id to avoid misplaced index
    if (zones.length > 0 && (!config.topics.sensors.topicType || config.topics.sensors.topicType === 'zone')) {
      logger.debug("sending topic '" + config.topics.sensors.zone.alarm + "' for " + configuredZones + ' zones')
      logger.debug("sending topic '" + config.topics.sensors.zone.active + "' for " + configuredZones + ' zones')
      logger.debug("sending topic '" + config.topics.sensors.zone.lowBattery + "' for " + configuredZones + ' zones')
      logger.debug("sending topic '" + config.topics.sensors.zone.fault + "' for " + configuredZones + ' zones')

      for (let i = 0; i < configuredZones; i++) {
        const zone = zones[i]
        let pub = _publish
        if (config.verbose) {
          pub = _publishAndLog
        }

        // single zone properties
        pub(getZoneTopic(config.topics.sensors.zone.alarm, zone.id), zone.alarm ? config.payloads.sensorOn : config.payloads.sensorOff)
        pub(getZoneTopic(config.topics.sensors.zone.active, zone.id), zone.bypass ? config.payloads.sensorOn : config.payloads.sensorOff)
        pub(getZoneTopic(config.topics.sensors.zone.lowBattery, zone.id), zone.lowbat ? config.payloads.sensorOn : config.payloads.sensorOff)
        pub(getZoneTopic(config.topics.sensors.zone.fault, zone.id), zone.fault ? config.payloads.sensorOn : config.payloads.sensorOff)
      }
    }
  }

  /**
   * publish single sensor state
   * @param {*} zone
   */
  this.publishSensor = function (zoneData) {
    _publishAndLog(getSensorTopic(zoneData.id), zoneData)
  }

  /**
   * publish the zone id -> name directory (retained) so HA can map a panel zone
   * number to a room. Built from the named zones cache (not the live sensor labels).
   * @param {*} zones
   */
  this.publishZoneDirectory = function (zones) {
    if (!zones || !config.topics.zonesDirectory) {
      return
    }
    const map = {}
    zones.forEach(zone => {
      if (zone && (zone.id || zone.id === 0)) {
        map[zone.id] = zone.name
      }
    })
    _publishAndLog(config.topics.zonesDirectory, {
      count: Object.keys(map).length,
      zones: map
    })
  }

  /**
   * publish the bridge health payload (retained) feeding the HA diagnostic
   * entities: panel link, polling and error counters.
   * @param {*} diagnostics
   */
  this.publishDiagnostics = function (diagnostics) {
    if (!diagnostics || !config.topics.diagnostics) {
      return
    }
    _publish(config.topics.diagnostics, diagnostics)
  }

  /**
   * publish single sensor state using cache and updating only changed properties (example: push notification)
   * @param {*} zoneId
   * @param {*} changed
   */
  this.updateStateSensor = function (zoneId, changed) {
    if (changed) {
      const topic = getSensorTopic(zoneId)
      const zoneData = (_cache.data[topic] || { payload: { id: zoneId } }).payload
      this.publishSensor({
        ...zoneData,
        ...changed
      })
      // allows next GetByWay to send full data
      _resetCache(topic)
    }
  }

  this.publishStateIAlarm = function (status, partial) {
    const topic = config.topics.alarm.state
    if (status) {
      if (partial) {
        // partial update (a single SetArea answer): keep the other areas'
        // cached statuses. Full polls pass no flag, so a removed area does not
        // linger in the retained payload forever.
        const oldStatus = (_cache.data[topic] || { payload: { } }).payload
        status = {
          ...oldStatus,
          ...status
        }
      }
      for (const statusNumber in status) {
        // decode status
        const areaStatus = status[statusNumber]
        // if (!(areaStatus)) {
        //   logger.info(`******** DEBUG ******* No AREA STATUS on : ${statusNumber}=${JSON.stringify(areaStatus)}`)
        // }
        const alarmState = _decodeStatus(areaStatus)
        status[statusNumber] = (config.payloads.alarm && config.payloads.alarm[alarmState]) || areaStatus
      }
    }
    _publishAndLog(topic, status)
  }

  this.publishAvailable = function (presence) {
    const m = {}
    m.topic = config.topics.availability
    m.payload = presence ? config.payloads.alarmAvailable : config.payloads.alarmNotvailable
    _publish(m.topic, m.payload)
  }

  this.publishConnectionStatus = function (connected, errorMessage, stack) {
    if (errorMessage) {
      logger.debug(`Publishing connection status: ${errorMessage}`, stack)
    }

    // stack traces and internal addresses go to the broker only when the user
    // explicitly opted in (config.diagnostics.exposeNetworkInfo, default off)
    const exposeNetworkInfo = !!(config.diagnostics && config.diagnostics.exposeNetworkInfo)
    _publish(config.topics.alarm.configStatus, {
      cacheClear: 'OFF',
      discoveryClear: 'OFF',
      cancel: 'OFF',
      connectionStatus: {
        // online if connected, auth, busy or ready
        connected,
        message: errorMessage || 'OK',
        stack: (exposeNetworkInfo && stack) || '',
        date: new Date()
      }
    })
  }

  this.publishEvent = function (data) {
    const m = {}
    m.topic = config.topics.alarm.event
    m.payload = data
    _publish(m.topic, m.payload)
  }

  /**
   * @param {*} zones
   * @param {*} on publish the entity configs
   * @param {*} deviceInfo
   * @param {*} reset clear every /config topic first. Deleting and recreating
   * the entities makes Home Assistant show them as unknown for a few seconds
   * and leaves a hole in their history, so it only happens on an explicit
   * request (the "Discovery Reset" switch) or when discovery is disabled and
   * cleanup is the whole point.
   */
  this.publishHomeAssistantMqttDiscovery = function (zones, on, deviceInfo, reset) {
    const now = Date.now()
    // with discovery off, clearing the configs is the only meaningful action
    reset = reset || !on
    logger.debug(`Discovery called: on=${on}, reset=${reset}, zones=${zones ? zones.length : 0}, discoveryInProgress=${discoveryInProgress}`)
    logger.debug(`Discovery zones: ${JSON.stringify(zones ? zones.map(z => ({ id: z.id, name: z.name, typeId: z.typeId })) : 'null')}`)

    if (discoveryInProgress) {
      const timeSinceStart = now - (lastDiscoveryCompletedAt || 0)
      if (timeSinceStart > 60000) {
        logger.warn(`Discovery stuck for ${timeSinceStart}ms, forcing reset...`)
        discoveryInProgress = false
        lastDiscoveryCompletedAt = 0
      } else {
        logger.warn(`Discovery already in progress, skipping... (stuck for ${timeSinceStart}ms)`)
        return
      }
    }

    if (now - lastDiscoveryCompletedAt < DISCOVERY_COOLDOWN_MS) {
      logger.info(`Discovery cooldown active (${DISCOVERY_COOLDOWN_MS}ms). Skipping.`)
      return
    }

    // FIX: input validation
    if (!zones || zones.length === 0) {
      logger.error('Discovery called with empty zones array, skipping...')
      return
    }

    discoveryInProgress = true
    logger.debug(`Starting discovery process at ${new Date().toISOString()}`)

    const safetyTimeout = setTimeout(() => {
      if (discoveryInProgress) {
        logger.warn('Discovery safety timeout reached, resetting discovery flag')
        discoveryInProgress = false
        lastDiscoveryCompletedAt = Date.now()
      }
    }, 30000)

    let resetMessages = []
    let discoveryMessages = []

    // FIX: generate all the messages before publishing
    try {
      if (reset) {
        logger.debug('Creating reset messages...')
        const discoveryInstanceReset = new IAlarmHaDiscovery(config, zones, true, deviceInfo)
        resetMessages = discoveryInstanceReset.createMessages()
        logger.debug(`Created ${resetMessages.length} reset messages`)
      } else {
        logger.info('Skipping discovery reset: entities are updated in place (no history gap)')
      }

      if (on) {
        logger.debug('Creating discovery messages...')
        const discoveryInstanceMain = new IAlarmHaDiscovery(config, zones, false, deviceInfo)
        discoveryMessages = discoveryInstanceMain.createMessages()
        logger.debug(`Created ${discoveryMessages.length} discovery messages`)
      }
    } catch (error) {
      logger.error(`ERROR in createMessages(): ${error.message}`)
      logger.error(`ERROR stack: ${error.stack}`)
      logger.warn('Discovery encountered errors but will continue with available messages')
      clearTimeout(safetyTimeout)
      discoveryInProgress = false
      lastDiscoveryCompletedAt = Date.now()
      return
    }

    // Phase 1: publish the reset messages
    if (resetMessages.length > 0) {
      logger.info(`Publishing HA discovery reset for ${resetMessages.length} topics`)
    }
    for (let index = 0; index < resetMessages.length; index++) {
      const m = resetMessages[index]
      if (m && m.topic) {
        logger.debug(`Discovery RESET topic: ${m.topic}`)
        _publishAndLog(m.topic, m.payload, { retain: true })
      } else {
        logger.warn(`Invalid reset message at index ${index}:`, m)
      }
    }

    if (!on) {
      logger.info('HA discovery reset requested with discovery disabled. Skipping entity publish.')
      clearTimeout(safetyTimeout)
      discoveryInProgress = false
      lastDiscoveryCompletedAt = Date.now()
      return
    }

    // Phase 2: publish the discovery messages after a delay.
    // The delay only gives HA time to process the cleanup: without a reset
    // there is nothing to wait for.
    const publishDelay = resetMessages.length > 0 ? 5000 : 0
    logger.info(`Setting up Home Assistant discovery (delay ${publishDelay}ms)...`)
    setTimeout(function () {
      logger.info(`Publishing HA discovery entities for ${discoveryMessages.length} topics`)

      for (let index = 0; index < discoveryMessages.length; index++) {
        const m = discoveryMessages[index]
        if (m && m.topic) {
          logger.debug(`Discovery topic: ${m.topic}`)
          _publishAndLog(m.topic, m.payload, { retain: true })
        } else {
          logger.warn(`Invalid discovery message at index ${index}:`, m)
        }
      }

      clearTimeout(safetyTimeout)
      discoveryInProgress = false
      lastDiscoveryCompletedAt = Date.now()
      logger.info('Discovery process completed successfully!')
    }, publishDelay)
  }

  // Function to force reset discovery flag (useful for debugging)
  this.resetDiscoveryFlag = function () {
    logger.info('Manually resetting discovery flag')
    discoveryInProgress = false
    lastDiscoveryCompletedAt = 0
  }
}
