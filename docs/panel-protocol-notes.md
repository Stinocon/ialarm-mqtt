# Panel protocol notes — iAlarm / Antifurto365 (Meian OEM)

Findings from a read-only probe of an end-of-life iAlarm panel (the product line
is discontinued and the firmware is frozen — everything below is terminal
knowledge, recorded so nobody has to rediscover it). Collected 2026-12-06 with
`bin/panel-probe.js` against a live panel, with the bridge polling concurrently.

## Concurrency

The panel accepts **multiple simultaneous Client sessions**: a second login
while the bridge holds one succeeds, and the bridge is never disturbed. The
"one TCP connection at a time" caution in the bridge's own code is a
conservative design choice, not a panel restriction.

## Login errors

`ERR|02` is returned when the panel **rejects the login** (wrong user or
password). It is not a command error: the response arrives on the `Pair/Client`
ack, before any command is sent.

## GetLog

`/Root/Host/GetLog` works and returns the panel's event log. No explicit offset
is required (0 is the default), 2 entries per call, paginated by even offsets,
newest first. Upstream documentation claims a depth of 512 entries.

**Content: system events only.** On the probed firmware the log contains
exclusively:

| Message | Zone field | Meaning |
|---|---|---|
| Communications test reports | 0 | periodic heartbeat to the monitoring service (~4h) |
| Arming Report | 47 | system armed |
| Disarm / Staying Report | 70 | system disarmed / night-stay armed |

Zone pseudo-numbers 0/47/70 are **system markers, not physical zones**. Routine
zone events (openings, alarms cleared, bypasses) do **not** appear in the log on
this firmware — a per-zone "last event" digest built from the panel's own
memory is therefore not achievable. Zone-referenced CID events such as
`Detector lost` (1381) would land here when they occur, with zone and date.

The log's tail can contain sentinel rows: entries with a `2004-01-01`-era date
or no date at all. They are worth counting, not trusting.

## GetEvents

Not a history. It returns the **configuration list of event types the panel is
set to report**: the eight alarm classes (Delay, Perimeter, Burglary, Emergency,
24 hour, Fire, Personal ambulance, Dismantled), the arm/disarm/staying reports
and the system fault reports (AC, battery). 28 entries, 14 per call.

## GetSensor

A **static per-zone configuration table**: 32 zones, 8 per call, one 9-digit
packed number per zone (`NUM,9,9`). No last-seen, no signal data. The encoding
of the digits is undocumented; the zone-type enum below is likely part of it.

## GetZoneType

The zone-type enum, 8 values: `NO` (normally open), `DE` (delay), `SI`
(instant), `IN` (interior/follow), `FO` (follow), `HO24` (24 hour), `FI` (fire),
`KE` (key).

## Practical consequences

- The only per-sensor communication signal this firmware exposes is the
  `wirelessLoss` supervision flag (the bridge already maps it to the
  `connectivity` entities). There is nothing deeper to dig for.
- `GetLog` remains useful as an authoritative record of system events —
  including supervision-loss CID codes, timestamped by the panel, surviving
  bridge restarts.
- The probe tool (`bin/panel-probe.js`) wraps all of the above with an
  adaptive-window log pull and a per-zone digest; it is the supported way to
  repeat these observations.
