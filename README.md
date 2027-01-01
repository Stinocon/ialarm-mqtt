# iAlarm to MQTT bridge

🚀 **Enhanced MQTT bridge for iAlarm with critical bug fixes and coexistence support.**

A MQTT bridge for iAlarm (https://www.antifurtocasa365.it/) and other Chinese "TCP IP" alarm systems like Meian and Emooluxr (via `ialarm` library).

## 🆚 Enhanced vs Original

This fork provides **critical fixes and improvements** over the original:

| Feature | Original | Enhanced Version |
|---------|----------|------------------|
| **Bugs #45 & #51** | ❌ Entity flip-flop, HA 2024.2+ issues | ✅ **FIXED** |
| **Entity Naming** | ❌ Ugly _2, _3, _4 suffixes | ✅ **Clean descriptive names** |
| **MQTT Prefix** | Fixed `ialarm` | ✅ **Configurable** (default: `ialarm-v2`) |
| **Unique IDs** | May conflict | ✅ **Suffix support** (`_ialarmv2`) |
| **Device Naming** | Generic | ✅ **Customizable suffix** |
| **Manufacturer** | Fixed `Meian` | ✅ **Configurable branding** |
| **Arm modes** | Full list (shows Night/Vacation/Custom buttons) | ✅ **Configurable `supported_features`** (default Home/Away) |
| **Zone ID mapping** | ❌ Not exposed | ✅ **Zone ID sensor + `id → name` directory** (`zoneId` feature) |
| **Bridge health** | ❌ Add-on log only | ✅ **Diagnostic entities** (link health, last poll, error counters — `diagnostics` feature) |
| **Discovery on restart** | ❌ Deletes and recreates every entity | ✅ **Updated in place** — no history gap (`hadiscovery.resetOnStart`) |
| **Panel unreachable at start** | ❌ Bridge hangs until restarted | ✅ **Retries forever with backoff** (5s → 60s) |
| **Polling during a command** | ❌ Never actually suspended (competed with the command for the panel link) | ✅ **Suspended and resumed**, with a 30s watchdog |
| **Change detection** | ❌ Nested values never compared (stale entities until the cache expired) | ✅ **Fixed** — see `npm test` |
| **Tests** | ❌ None | ✅ **112 checks** against a real broker, no panel needed |
| **Connection** | Single connection only | ⚠️ **One socket for all messages** (conservative design; the panel was observed accepting multiple sessions — see [protocol notes](docs/panel-protocol-notes.md)) |

> ⚠️ **Disclaimer — "vibecoded" fork.** All enhancements and fixes in this fork (vs the
> original [maxill1/ialarm-mqtt](https://github.com/maxill1/ialarm-mqtt)) were *vibecoded*:
> developed with AI assistance rather than hand-written by a maintainer with deep knowledge
> of the codebase. They are tested as documented and work for the maintainer's setup, but
> use them at your own risk.

## 🔧 Coexistence Configuration

**Note on concurrent connections:** a read-only probe of the panel (see [docs/panel-protocol-notes.md](docs/panel-protocol-notes.md)) observed it accepting **multiple simultaneous client sessions** without disturbing an existing one, so running two bridges side by side may work on this firmware. That is an observation on one end-of-life firmware, not a guarantee: the bridge itself is designed around a single socket, and running the original and this enhanced version simultaneously remains untested. This enhanced version provides better configuration options and can replace the original add-on:

```yaml
branding:
  prefix: "ialarm-v2"              # MQTT topic prefix (vs "ialarm")
  uniqueIdSuffix: "_ialarmv2"      # Prevents HA entity conflicts  
  deviceNameSuffix: " (ialarm)"    # UI clarity
  manufacturer: "Antifurto365"     # Custom manufacturer
```

**Result:** Topics use `ialarm-v2/*` instead of `ialarm/*`, devices show as "iAlarm Security Panel (ialarm)", and all entities have unique identifiers.

## Features
- arm home
- arm away
- disarm
- zone info (ok/problem, open, alarm, bypass, fault, low battery, signal loss)
  - Note: to obtain "open" in real time enable DoorDetect ("Ispezione sensori porta") in the panel options (`http://192.168.1.x/Option.htm`).
  - PIR zones (zone type resolving to `motion`, or name/type containing "PIR") get `device_class: motion` on their alarm binary sensor, so HA shows them as motion sensors
- Home Assistant [MQTT Discovery](https://www.home-assistant.io/docs/mqtt/discovery/)
- configurable arm modes via `hadiscovery.supportedFeatures` (default `["arm_home", "arm_away"]`) — hides the unused Night/Vacation/Custom-bypass buttons in HA
- zone ID indicators (enable the `zoneId` feature):
  - a diagnostic **Zone ID** sensor on each zone device (the panel zone number, e.g. `6`)
  - a global **zone directory** sensor on the alarm device whose attributes hold the full `id → name` map (published retained to `{prefix}/zones/directory`), handy for automations such as "which open zone is blocking arming?"
  - both ship with clean default entity IDs (`sensor.<zone>_ialarm_id_zona`, `sensor.ialarm_zone_directory`) via `default_entity_id`. HA only applies this on first creation, so delete any previously-created zone ID entities once to have them recreated with the clean IDs.
- arm/disarm and bypass suspend the status polling while their command is in flight, so a poll never competes with a command on the panel link (a conservative design — the panel was observed accepting multiple sessions, see the protocol notes). A watchdog restarts the polling if a command never gets an answer. Availability and diagnostics run on their own timers and are never suspended.
- reconnection to the panel with exponential backoff (5s doubling up to 60s), retried for as long as the panel is unreachable. Previously the retry was gated behind an error counter that a panel unreachable at start-up could never reach, and the bridge sat idle until someone restarted it.
- bridge diagnostics (enable the `diagnostics` feature) — four diagnostic sensors on the alarm device, all fed by a single retained payload on `{prefix}/alarm/diagnostics`:
  - **Diagnostics** (`sensor.ialarm_diagnostics`) — `ok` / `degraded` / `starting` / `offline`, with the whole payload as attributes (panel status, uptime, counters, `lastError`, `zonesLoaded`, `reconnectAttempts`, `nextReconnectAt`, `lastDiscoveryAt`, …)
  - **Last poll** (`sensor.ialarm_last_poll`) — timestamp of the last successful read from the panel
  - **Connection errors** and **Panel disconnections** — counters since the bridge started
  - published on their own timer (`server.polling_diagnostics`, default 60s) plus immediately on connect/disconnect/error/discovery, so the HA recorder is not flooded at the status-polling rate
  - deliberately **without an availability topic**: availability goes offline exactly when the panel link drops, which is when these values are worth reading. Use the `lastUpdated` attribute to judge freshness.
- optional MQTT over TLS: `mqtt.tls: true` connects with `mqtts://` (`mqtt.rejectUnauthorized` defaults to true; set it to false only for a broker whose self-signed certificate you cannot install, optionally via `mqtt.ca: /path/to/ca.crt`). The default remains plaintext `mqtt://` for backward compatibility — broker credentials are sent in the clear unless you enable TLS. The panel link itself is plaintext TCP, a hardware/protocol limitation.
- `diagnostics.exposeNetworkInfo: true` (default **false**) additionally publishes the panel/broker `host:port` pairs and error stack traces to the MQTT topics. Off by default, so internal network details stay off the broker.
- graceful shutdown on SIGINT/SIGTERM (container stop): publishes the offline availability, closes the panel socket and the MQTT connection, exits 0. An unexpected MQTT broker loss still exits the process with code 1 and relies on the container restart policy; the broker-side Last Will publishes the retained offline availability in the meantime.
- command validation: zone and area numbers arriving on MQTT command topics are validated numerically (zones 1–128, areas 1–`server.areas`). Zone 0, area 0 and out-of-range commands are rejected instead of reaching the panel as index -1.

> Most users run this through the Home Assistant add-on
> ([Stinocon/addons](https://github.com/Stinocon/addons)) — see its README for the full,
> fork-specific configuration. The steps below are for running the bridge standalone.
> Links marked _(original project wiki)_ point to the upstream maxill1 wiki for general
> reference; they predate this fork's enhancements.

## Quick start
1) Install (npx / npm -g / Docker)
- Installation _(original project wiki)_: https://github.com/maxill1/ialarm-mqtt/wiki/Installation

2) Configure
- Copy and edit `templates/tmpl.config.yaml` (or use the generated `templates/full.config.yaml`)
- Config reference _(original project wiki)_: https://github.com/maxill1/ialarm-mqtt/wiki/Configuration

3) Run
```bash
node ./bin/ialarm-mqtt.js -c /path/to/config/folder
```

## Home Assistant integration
- Discovery is automatic if enabled in config.
- Entities have stable `unique_id`; HA will keep the same `entity_id` across restarts.
- General docs and examples _(original project wiki)_: https://github.com/maxill1/ialarm-mqtt/wiki/Home-Assistant-Integration

### Discovery topics and controls
- Reset/trigger discovery via MQTT (see `topics.alarm.*` in config):
  - `{prefix}/alarm/discovery` (publish any payload) - default: `ialarm-v2/alarm/discovery`
    - with payload evaluating to ON/True → performs cleanup then publishes discovery
    - with discovery disabled in config → performs cleanup only
  - `{prefix}/alarm/resetCache` → clears internal cache and republishes states - default: `ialarm-v2/alarm/resetCache`

**Note:** Replace `{prefix}` with your configured `branding.prefix` value (default: `ialarm-v2`).

Behavior notes:
- On start the entity configs are published straight away and Home Assistant updates the existing entities in place. No cleanup is sent, so entities are never deleted and recreated and their history has no gap.
- A cleanup **is** sent when you ask for one over `{prefix}/alarm/discovery` (the **Discovery Reset** switch), or when discovery is disabled in config — there, clearing the configs is the whole point. After a cleanup the entity configs follow 5 seconds later, to give HA time to process it.
- Set `hadiscovery.resetOnStart: true` to restore the old behaviour (cleanup at every start). You only need it if you routinely disable features and want the orphaned entities removed automatically; the Discovery Reset switch does the same on demand.
- Rapid re-triggers are ignored during a short cooldown to prevent duplicate discovery.
- The cleanup covers all 128 addressable zones, so it is roughly a thousand MQTT messages: skipping it on start is also why start-up is quieter.

## Breaking change compliance (HA 2024.2+ naming rules)
Home Assistant 2024.2+ forbids entity names equal to, or starting with, the device name. This project now:
- Uses a more specific device name (defaults to `iAlarm Security Panel` if not provided)
- Removes device/type prefixes from entity display names (e.g. switches are now `Discovery Reset`, `Cache Reset`, `Clear Triggered`)
- Keeps `unique_id` stable so existing `entity_id` are preserved by HA

If HA had previously nulled names due to violations, new compliant names will be applied on next discovery.

## Upgrade note — zone entity unique_ids

The hardcoded Italian room-name mapping inside the discovery naming logic was removed (it encoded one specific home's room layout in a public repository). A zone whose **entire** cleaned name matched that mapping (e.g. a zone named exactly `Bagno`) now keeps its own name in the `unique_id` instead of the mapped one. Home Assistant treats those zones' entities as **new** on the first discovery after the upgrade: delete the orphaned old entities and re-apply any manual renames. All other zones keep their existing `unique_id` and are unaffected.

## Tests

```bash
npm install
npm test
```

The suites drive the real bridge against a throwaway MQTT broker (`aedes`, a dev dependency) —
no panel and no Home Assistant needed. They take roughly two minutes, most of it spent waiting
out the reconnection backoff and the polling watchdog, which are the behaviours worth pinning
down. The output is verbose because the bridge logs as it runs; the lines that matter are
`ok` / `FAIL` and the per-suite totals:

```bash
npm test 2>&1 | grep -E "^(===|  ok|  FAIL|  [0-9]+ ok)|^all suites"
```

| Suite | What it protects |
|-------|------------------|
| `message-compare` | that a changed payload is recognised as changed, nested values included — a miss leaves an entity stale until the cache expires |
| `discovery` | the discovery payloads, and above all that `unique_id` and `default_entity_id` do not move: Home Assistant keys your manual renames to them |
| `discovery-reset` | that a normal start never deletes entities, and that an explicit reset still does |
| `reconnect` | that an unreachable panel is retried with a growing backoff instead of hanging |
| `polling` | that a command suspends the status polling, its answer resumes it, the watchdog covers an answer that never comes, and invalid zone/area command numbers (0, out of range) are rejected before reaching the panel |
| `panel-probe` | the event-log digest math: window filtering, per-zone stats, supervision-loss detection, the adaptive pull that stops at the window boundary instead of draining the whole log |

`test/helpers/fake-ialarm.js` stands in for the panel library, so `index.js` can be exercised
end to end without hardware; it is installed through a module hook, which is why the polling
suite runs in its own process.

## Panel probe utility

`bin/panel-probe.js` is a read-only maintenance harness for the panel commands the bridge
never issues at runtime — `GetLog`, `GetEvents`, `GetSensor`, `GetZoneType` — plus an identity
check. It picks the connection details up from `/data/options.json` when run inside the add-on
container, or from `--host/--username/--password` otherwise, never logs credentials and writes
a JSON report:

```bash
node bin/panel-probe.js                      # identity + event log digest (7-day window)
node bin/panel-probe.js --all --out report.json
```

What the panel actually answers, and what it does not, is documented in
[docs/panel-protocol-notes.md](docs/panel-protocol-notes.md) — read it before assuming the log
holds per-zone events, because on the current firmware it does not.

## 🔗 Repository Links

- **Enhanced Source Code:** https://github.com/Stinocon/ialarm-mqtt
- **Home Assistant Add-on:** https://github.com/Stinocon/addons
- **Original Repository:** https://github.com/maxill1/ialarm-mqtt

## Changelog

See the [git tags / releases](https://github.com/Stinocon/ialarm-mqtt/tags) and commit history
for the full version history. The packaged add-on also keeps a user-facing changelog in
[`addons/ialarm-mqtt/CHANGELOG.md`](https://github.com/Stinocon/addons/blob/master/ialarm-mqtt/CHANGELOG.md).

## Troubleshooting
Common issues and hints _(original project wiki)_: https://github.com/maxill1/ialarm-mqtt/wiki/Troubleshooting

## License
MIT
