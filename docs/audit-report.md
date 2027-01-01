# Engineering audit report — ialarm-mqtt

Full-codebase audit, security hardening and refactoring. Conducted read-only
first (Phases 1–2), then remediated under an approved plan (Phases 3–5).
All changes are **uncommitted** in the working tree; nothing was pushed, no
releases were published, no real alarm panel or production broker was touched.

Baseline before remediation: `npm test` 101/101 pass, `eslint` clean,
`npm audit --omit=dev` **4 vulnerabilities** (3 high, 1 moderate).
After remediation: `npm test` **112/112 pass**, `eslint` clean,
`npm audit --omit=dev` **0 vulnerabilities**.

## A. Executive summary

The project was in better shape than average for its class: a real test suite
(101 checks against a throwaway broker with a fake panel module), recent fixes
for reconnection, polling suspension and nested-payload comparison, and no
committed secrets. The audit found no CRITICAL issues, but four HIGH ones:
plaintext-only MQTT with no TLS option, internal network details published to
the broker, four known dependency vulnerabilities, and a debug mode that
published **fake alarm states** to Home Assistant. All four are fixed. A
verified zone-0/area-0 command-validation bug (index -1 sent to the panel) is
fixed with regression tests. Personal data (a specific home's room-name
mapping, LAN IPs) was removed from the public tree — with a documented
migration impact on zone `unique_id`s (see "Upgrade note" in the README).

## B. Repository inventory

41 project files (excluding `node_modules` and `.git`), all inspected:
bridge core (`index.js`), 6 utils modules, 3 bin scripts, 4 config templates,
Dockerfile + 2 build scripts, 7 test suites + 7 helpers, README, protocol
notes, package manifests/lockfile, eslint/git/npm/docker ignore files,
4 GitHub issue templates, LICENSE. Full per-file inventory with statuses is
maintained in the audit working notes; every file is REVIEWED, all modified
files are TESTED via the suite, and the changed behavior is VERIFIED by the
gates in section L.

Stack: Node.js ESM, no framework. Runtime deps: `ialarm` (panel TCP protocol),
`mqtt`, `yaml`. Dev: `aedes` (test broker), eslint. Docker: node:22-alpine.

## C. Security assessment

| ID | Severity | Finding | Status |
|---|---|---|---|
| F-01 | HIGH | MQTT hardcoded `mqtt://`; broker credentials cleartext; no TLS option | FIXED — `mqtt.tls`/`rejectUnauthorized`/`ca` options, default unchanged |
| F-02 | HIGH | Diagnostics payload published panel/broker `host:port`; configStatus published error stack traces | FIXED — gated behind `diagnostics.exposeNetworkInfo` (default false) |
| F-03 | HIGH | 4 known vulns in prod tree: `ws@7.5.9`, `minimatch`/`brace-expansion` (via `mqtt@4.3.7`), `yaml@1.10.2` | FIXED — `mqtt@4.3.8` (ws@7.5.16), `yaml@1.10.3`, `ialarm@0.6.7`, lockfile refreshed; audit now 0 |
| F-04 | MEDIUM | Home room-name mapping hardcoded in discovery logic; LAN IPs in templates; Italian comments/emoji | FIXED — mapping removed, IPs replaced with RFC 5737 TEST-NET-1, comments anglicized |
| F-05 | MEDIUM | CLI echoed every argument value (incl. `-p`) to the console | FIXED — value logging removed |
| F-06 | LOW | Docker ran as root, `npm install` instead of `npm ci` | FIXED — `npm ci --omit=dev`, `USER node` |
| F-07 | LOW | Upstream metadata: `package.json` repository (git:// maxill1), docker scripts pushing to upstream Docker Hub, stale issue templates | FIXED — fork URLs, `IMAGE_REPO` required env in build scripts, templates updated |

Git history scan (`-S password` over all refs): only placeholders, no real
credentials ever committed. No secrets were reproduced in this report.

Deliberate exclusions: README emoji style (pre-existing public-prose style,
not changed unilaterally); Italian HA display-name strings (`' Stato'`,
`'ID Zona'`, …) — runtime localization for the user's Italian install,
changing them would rename entities in the UI; the panel TCP link remains
plaintext (hardware/protocol limitation, now documented).

## D. Code quality assessment

Fixed: dead code (commented-out debug blocks, unused `discoveryStartTime`,
`logger.debug && logger.debug` no-op pattern, dead CLI flag echo), the
`setInterval`-with-async-callback command dispatch (rejections bypassed the
try/catch — now a recursive timeout with proper error handling, F-11),
`Math.max(...zones)` -Infinity edge (F-12), config error paths that masked a
YAML syntax error behind a missing-config.json fallback and leaked the whole
topics config into error messages (F-20). Remaining, documented as accepted:
`MessageCompare` treats two `Date` objects as equal (pinned as intentional by
tests); discovery reset publishes ~1000 retained messages (explicit user
action only); `full.config.yaml` carries a hardcoded `ialarm/` topics section
that overrides branding-derived defaults for add-on users (pre-existing
template inconsistency, left untouched because it is load-bearing for the
add-on).

## E. MQTT reliability assessment

Connection lifecycle, LWT (retain matches availability retain — correct),
subscription restoration on reconnect, cache/diff publishing and discovery
cooldown were reviewed and are sound. Fixed: any broker `error` event (including
non-fatal ones) used to kill the process with `exit(1)` and no graceful cleanup
(F-10/F-14) — now `error` only logs, `close` carries the disconnect callback,
SIGINT/SIGTERM perform a graceful shutdown (offline publish, socket close,
exit 0), and an intentional `disconnect()` never triggers the disconnect
callback. Unexpected broker loss still exits with code 1 by design (container
restart policy provides the backoff; the LWT covers availability meanwhile) —
this behavior is now documented in the README. Verified that mqtt.js v4 emits
`close` on initial connection failure, so broker-down-at-startup behavior is
unchanged.

## F. Alarm functional assessment

Fixed — F-08 (HIGH): `config.debug` made arm/disarm publish the *command* as
the new alarm state without panel confirmation ("DEBUG MODE: FAKING SET
COMMAND"). Removed entirely per the approved decision; debug now affects
logging only. A communication failure can no longer be made to look like a
real armed/disarmed state through this path.

Fixed — F-09 (MEDIUM, verified by execution before the fix): MQTT command
topics deliver zone/area numbers as strings; `"0"` is truthy, passed the old
`!zoneNumber` check, and `"0" - 1 = -1` was sent to the panel as the zone
index. Zone and area numbers are now validated numerically (zones 1–128,
areas 1–`server.areas`) before any command is built; invalid commands are
rejected *before* polling is suspended. Regression tests added (zone 0,
zone 129, area 0 — all rejected; zone 100 still accepted).

Fixed — F-13 (LOW): full status polls now replace the retained alarm-state
payload instead of merging, so a removed area's `status_N` no longer lingers
forever; single-area `SetArea` answers still merge (partial flag).

Reviewed and sound: unknown states fall through the decoder explicitly,
push events with zone 0 (Tamper) are published with clean descriptions,
availability goes offline on panel disconnect and is not undone by the
service timer, stale-data health is exposed via diagnostics (`degraded` after
3 missed poll cycles).

## G. Home Assistant compatibility

Discovery payloads, availability semantics, retained configs and
`unique_id` stability were reviewed and pinned by tests. One deliberate,
documented breaking change: removing the hardcoded room-name mapping (F-04)
changes the `unique_id` of zones whose **entire** cleaned name matched it
(e.g. exactly `Bagno`) — HA treats those as new entities on first discovery
after upgrade. Migration instructions are in the README ("Upgrade note").
All other zones keep their `unique_id`. Diagnostic entities deliberately
carry no availability block (documented rationale unchanged).

## H. Performance assessment

No bottlenecks found requiring changes. Polling rates, diagnostics throttling
(5s min interval + own timer), discovery cooldown and the publish cache are
all reasonable. The 128-zone discovery iteration only emits configs for
existing zones outside reset mode.

## I. Dependency assessment

`mqtt@4.3.7 → 4.3.8`, `yaml@1.10.2 → 1.10.3`, `ialarm@0.6.6 → 0.6.7`
(minor/patch bumps, evaluated — no blind major upgrade; mqtt 5.x remains a
future, separately-tested decision). `npm audit fix` refreshed transitive
`ws` to 7.5.16 and `minimatch`/`brace-expansion` within semver ranges.
`npm audit --omit=dev`: **0 vulnerabilities**. Dev deps (eslint 8, aedes 1.x)
are outdated but dev-only; upgrading eslint to 10 is a separate effort.

## J. Documentation assessment

Fixed: README contradicted `docs/panel-protocol-notes.md` on the
one-connection panel limit (F-17) — README, code comments and test comments
now reflect the probe finding (multiple sessions observed; single-socket
design kept as conservative); README test count 79 → 112 (F-18); new config
options (`mqtt.tls`, `mqtt.rejectUnauthorized`, `mqtt.ca`,
`diagnostics.exposeNetworkInfo`) documented in README and as commented
examples in `templates/tmpl.config.yaml`; graceful-shutdown and
broker-loss-exit behavior documented; unique_id migration note added.
Template LAN IPs replaced with documentation-range addresses.

## K. Changes implemented

21 files modified, +371/−274 lines (plus lockfile refresh):

- `index.js` — F-08 debug fake-state removed; F-09 numeric zone/area
  validation; F-11 command dispatch rewrite; F-12 empty-zones guard; F-13
  partial state publish; F-10 graceful `stop(exitCode)` + SIGINT/SIGTERM;
  F-17 comment corrections; dead code removed.
- `utils/mqtt-publisher.js` — F-01 TLS options; F-10 error/close handling +
  `disconnect()`; F-02 stack gate; F-13 partial flag; typo `cliendId`;
  dead code; comments anglicized (worker).
- `utils/config-handler.js` — new defaults (tls, rejectUnauthorized,
  diagnostics.exposeNetworkInfo); F-20 error message + YAML fallback fix.
- `utils/diagnostics.js` — F-02 host:port gate.
- `utils/mqtt-hadiscovery.js` — F-04 room-name mapping removed; comments
  anglicized (worker).
- `bin/ialarm-mqtt.js` — F-05 argument value logging removed.
- `Dockerfile` — F-06 `npm ci --omit=dev`, `USER node`.
- `docker-utils/*.sh` — F-07 required `IMAGE_REPO` env (worker).
- `package.json` / `package-lock.json` — F-03 dependency bumps; F-07
  repository URL (worker).
- `.github/ISSUE_TEMPLATE/*` — F-07 fork metadata (worker).
- `templates/*` — F-04 documentation-range IPs; new option examples.
- `test/discovery.test.js`, `test/polling.test.js`,
  `test/discovery-reset.test.js` — new default/exposure checks, zone/area
  edge regression tests, updated pinned identifiers, client hygiene.
- `README.md` — F-17/F-18 fixes, new feature documentation, upgrade note.
- `docs/audit-report.md` — this report (new).

## L. Test results

Executed (all after remediation, on the final tree):

- `npm test` — **112/112 checks pass** (message-compare 14, discovery 45,
  discovery-reset 10, reconnect 6, panel-probe 20, polling 17). Before: 101/101.
- `npx eslint .` — clean, exit 0.
- `npm audit --omit=dev` — **0 vulnerabilities** (before: 4).
- TLS scheme check (scratch script, not committed): with `mqtt.tls: true`
  the client attempts `mqtts://` and a TLS handshake (verified against a
  plaintext broker); non-fatal broker errors no longer terminate the process.
- Zone-0 bug verified by execution **before** the fix (`"0"` truthy,
  `"0"-1 = -1`), then pinned by regression tests after.
- Worker diffs (metadata, comment anglicization) reviewed line-by-line
  before integration; gates re-run on the integrated tree.

Limitations: no live TLS broker test (no certificates available — scheme
selection verified, handshake against a real TLS broker not); no test against
real alarm hardware (by design); the Docker image was not built (no docker
run performed — Dockerfile changes are reviewed, not executed); SIGTERM
handling is exercised by code review, not by an automated test.

## M. Remaining issues

- mqtt 5.x upgrade (major) not attempted — separate effort with its own
  test cycle.
- Dev dependencies (eslint 8, aedes 1.x) outdated; dev-only exposure.
- `full.config.yaml` hardcoded `ialarm/` topics override branding defaults
  for add-on users (pre-existing; left untouched as load-bearing).
- README emoji style and Italian HA display names deliberately kept
  (see section C exclusions).
- Live-TLS, Docker-build and SIGTERM paths verified by review/scheme-check
  only, not end-to-end (section L limitations).
- The `voice` skill referenced by the global AGENTS.md is not installed in
  this environment; README prose followed the repo's existing style.

## N. Final assessment

The bridge is materially more secure and safer than at audit start: zero
known dependency vulnerabilities, an opt-in TLS path, no internal network
details on the broker by default, no fake alarm states, and command inputs
validated before they can reach the panel. The test suite grew from 101 to
112 checks and pins the new behavior. It is reasonable to call the project
production-quality for its intended use (a homelab alarm bridge behind a
trusted broker) **with** the documented caveats: plaintext panel link
(hardware limitation), plaintext MQTT unless TLS is enabled, and the
unique_id migration for mapped-name zones. Not verified: behavior against
real panel hardware and a real TLS broker — both explicitly out of scope for
this audit.
