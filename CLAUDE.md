# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Gladys Assistant **external integration** (Node 22+, ESM, no build step, one runtime
dependency: `@gladysassistant/integration-sdk`) that tracks Apple devices through **Find My**
(iCloud) and exposes them as **presence sensors**. One Gladys device per Find My device:
presence (binary, the scene trigger), distance from home, position accuracy, position (text),
position age, battery and charging (when reported), and a Ring button. Gladys 5.1+ adds widgets,
scene triggers and scene actions. AirTags and other Find My accessories are not readable through
this API (documented in the user docs).

## Commands

```bash
npm install
npm test                                   # node --test (built-in runner)
node --test test/srp.test.js               # one file
node --test --test-name-pattern "radius"   # one test by name
npm run lint                               # eslint .
npm run format:check                       # prettier --check . (CI gate)
npm run format                             # prettier --write .
```

CI runs `format:check`, `lint`, `test`. Releases: **Actions → Release** only (bumps
`package.json`, manifest `version` + `docker_image`, re-runs Prettier, tags, builds).

## Architecture

```
index.js                 SDK wiring: initialize(), 2FA actions, health reporting, widgets, scenes
src/config.js            defaults, bounds, Gladys poll tick (gladysPollFrequency), helpers
src/homeLocation.js      the picked Gladys house (`home_house`) and the coordinates pre-fill
src/icloud/srp.js        Apple's SRP-6a sign-in maths
src/icloud/client.js     iCloud client: sign-in, 2FA (trusted devices / SMS), Find My calls
src/tracker.js           AppleDeviceTracker: session, refresh, polls, health, ring (one account)
src/fleet.js             TrackerFleet: one tracker per iCloud account (main + optional second)
src/presence.js          distance (great circle) and home/away decision with accuracy
src/devices/appleDevice.js  discovery payload and states of one device
src/devices/index.js     device helpers
src/scenes.js            scene trigger events and action outputs
src/widgets.js           dashboard widgets
```

### Invariants worth knowing

- **Two iCloud accounts** (Apple allows one family per person, so a person already in another
  family is read through their own Apple ID): `apple_id_2` / `apple_password_2` /
  `include_family_2` (off by default) / `icloud_session_2`. Each account is a full, unchanged
  `AppleDeviceTracker` (`accountConfig()` maps its keys to the usual ones); `TrackerFleet` only
  spans them: one catalog for both (each `publishDiscoveredDevices` replaces the Discover list),
  device → account routing, a device both see is kept by the main account, "devices at home"
  counted across both. External ids do not depend on the account. `index.js` keeps one problem
  per account and shows them together (connected with a warning while one account works). With
  the second account empty, every message stays as with a single account. The 2FA actions and
  `forget_session` take an `account` field (`auto`/`all`, `main`, `second`).

- **The iCloud session is stored in the Gladys config**, outside `config_schema`
  (`icloud_session`, JSON), with `gladys.setConfig()` — so a restart does not ask for a new
  two-factor code. The Apple ID password is a `secret` field. Never log either.
- **Two-factor flow**: Apple pushes a code to trusted devices (or SMS on request); the user types
  it with the `submit_2fa_code` action. The connection status names where the code was sent.
- **An expired session is replayed once** with a forced sign-in (refresh, ring, message all go
  through `withSessionRenewal`); if Apple wants a new 2FA code, `tracker.onHealth` reports it in
  the Configuration screen instead of freezing silently. At most one forced sign-in per 15 min
  (account lock risk), and failed refreshes back off exponentially.
- **A startup sign-in that fails on an outage** (network, Apple 5xx = `ICloudUnavailableError`)
  is retried by the tracker (1, 5, 15, 30, 60, 120 min); refused credentials and 2FA never are.
  The retry state is saved in the config (`signin_retry` / `signin_retry_2`, outside
  `config_schema`) so a restart waits for the due attempt; the buttons pass `manual` and sign in
  at once.
- **Polling**: devices carry `should_poll: true` (a core before 5.3 never polls without it; 5.3
  sets it from `poll_frequency`, the flag stays explicit) and the slowest
  Gladys tick not above the configured interval (Gladys only accepts 1 s–60 s in ms, any other
  value rejects the whole discovery). The configured interval (60–3600 s) is enforced by the
  tracker.
- **No fake values**: Apple's 0 % battery of an unreachable device is not published; charging is
  `input/binary` (a battery category fired false low-battery alerts); positions vaguer than
  `max_accuracy` are ignored. Stable values are re-published so Gladys never shows "no recent
  value".
- **States published before creation are lost**: `onDeviceCreated` / `onDeviceUpdated` force a
  read.
- **Every feature declares `min`/`max`** (NOT NULL in Gladys). Ring is `button/push`.
- **Home coordinates are personal data**: pre-filled from the Gladys house (`"location": true` in
  the manifest), they only serve the distance computation. A house picked in `home_house`
  (`source: "houses"`, Gladys 5.2+) wins over them, in memory only; a deleted or unlocated house
  is reported through the connection status, never read as 0, 0.
- **State dedupe is the SDK's** (`publishChangedStates`, 30 min heartbeat): a device flagged for a
  full publish is forgotten (`forgetPublishedStates`) right before it.
- Widget, trigger and action keys are stored by users: never rename them.

### Manifest

`test/manifest.test.js` keeps `gladys-assistant-integration.json` in sync with `DEFAULT_CONFIG`,
the bounds and the handlers, and pins the catalog fields (`categories`, `keywords`, no
`countries`: Find My works everywhere) with `gladys_version >=5.3.0` (5.2 for the `houses` select,
5.3 for `keywords`).

## Testing

No network: the iCloud endpoints are stubbed; SRP is checked against known vectors;
`test/helpers/fakeGladys.js` stands in for the SDK.

## Conventions

Prettier formats, ESLint catches mistakes. Comments explain **why** (many document real Apple
behaviours). User-facing text is `{ en, fr, de, es }` (`LANGUAGES` / `localize` in
`src/i18n.js`, English as the fallback); `docs/en.md`, `docs/fr.md`, `docs/de.md`, `docs/es.md`
stay in sync. The container rootfs is read-only: write nothing.
