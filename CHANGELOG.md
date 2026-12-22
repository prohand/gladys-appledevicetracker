# Changelog

All notable changes to this integration are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[semantic versioning](https://semver.org/), bumped by the Release workflow.

## [Unreleased]

## [2.7.7] - 2026-12-22

- Maintenance release, no functional change.

## [2.7.6] - 2026-12-21

### Fixed

- A sign-in that Apple refuses with **code -900007** (the bot check of its sign-in page, asked for
  when the attempts look suspicious) no longer shows a bare "HTTP 400": the Configuration screen
  explains it and says to wait a few hours before trying once more. The integration does not try
  to pass that check and never retries it on its own.
- Other refusals that carry only an Apple code now name it ("HTTP 400, code …").

## [2.7.5] - 2026-12-21

### Fixed

- **Signing in to iCloud failed with "HTTP 503" for days**: Apple now refuses a sign-in request
  that does not name its frame (`X-Apple-Frame-Id`, sent by icloud.com) and answers 503 from any
  network, which read as an Apple outage or a blocked IP. The header is now sent with every sign-in
  request.

## [2.7.4] - 2026-12-19

### Changed

- The automatic sign-in retry after an outage is saved in the Gladys config (`signin_retry`,
  `signin_retry_2`, outside the configuration screen): a restart of the container (an update, a
  reboot) keeps waiting for the attempt that was due, and the delays go on instead of starting again
  from 1 min. "Test the iCloud connection" and the code buttons still sign in at once. A state older
  than a day is forgotten.

## [2.7.3] - 2026-12-19

### Fixed

- While the sign-in fails (Apple answering 503, a code awaited), each poll of a device no longer
  logs "is not in the Find My list": nothing was read yet. The device is still published by its
  first poll once signed in.
- The Configuration buttons that sign in ("Test the iCloud connection", the two code buttons) are
  logged, so an attempt they start can be told apart from an automatic one.

## [2.7.2] - 2026-12-19

### Fixed

- "Send me a new two-factor code" (and "by SMS") pressed while the last sign-in had failed (Apple
  answering 503) asked Apple's two-factor endpoints with no sign-in attempt (three HTTP 401), then
  signed in anyway, and could say "a new code was sent" when nothing was. It now runs one sign-in
  and shows why it failed.
- A sign-in that keeps failing on an Apple outage logs one line per attempt instead of the same
  error twice with its full stack.

### Changed

- The automatic sign-in after an outage now waits 1, 5, 15, 30, 60, then 120 minutes (was every 30
  minutes): Apple can answer 503 for hours when it limits the sign-ins of an account or network,
  and an attempt every 30 minutes kept that limit alive.

## [2.7.1] - 2026-11-24

### Fixed

- "Send me a new two-factor code" (and "by SMS") failed with **HTTP 412** when Apple had dropped
  the pending sign-in attempt: the push of the sign-in worked, the new code a minute later did not
  (community thread, post #32). Apple now gets a new sign-in attempt in that case, which sends a
  fresh code. The "too many codes" lock still stops there.
- A right two-factor code that Apple answers with **HTTP 412** and a repair session token (an
  Apple ID with pending steps, such as new terms) is accepted, as Apple then trusts the session.
- When Apple refuses to send a code because the Apple ID needs attention, the Configuration
  screen says to sign in once on icloud.com with it.

## [2.7.0] - 2026-11-24

### Added

- An optional **second iCloud account**. Apple lets a person belong to one family only: someone
  already in another family (shared for Apple Music, for instance) cannot appear through
  "Include family devices", so their devices are now read through their own Apple ID. Its own
  two-factor code, its devices next to yours in the Discover tab, a device both accounts see read
  once (by the main account), and a Configuration screen that names the account with a problem
  while the other one keeps working.
- An **Account** field on the two-factor actions ("Automatic" by default: the account waiting for
  a code) and on "Forget the saved session" (both accounts by default).

### Changed

- After "Forget the saved session", the Configuration screen says the integration is signed out
  instead of asking for the Apple ID and password.

## [2.6.4] - 2026-11-16

- Maintenance release, no functional change.

## [2.6.3] - 2026-11-16

- Update `@gladysassistant/integration-sdk` to 0.16.1 (security update).

## [2.6.2] - 2026-11-16

- Maintenance release, no functional change.

## [2.6.1] - 2026-10-30

- Maintenance release, no functional change.

## [2.6.0] - 2026-10-25

### Added

- Search keywords in the Gladys catalog (iCloud, iPhone, iPad, MacBook, Apple Watch, AirPods,
  GPS, geofencing…), so the integration is found by what users type.

### Changed

- **Gladys 5.3.0 or later is now required** (the catalog keywords are a Gladys 5.3 manifest
  field).
- Gladys integration SDK 0.16.
- The pull-request CI runs the store checks without the image check, and the Release workflow
  runs the full store check once the image is published.

## [2.5.1] - 2026-10-23

- Maintenance release, no functional change.

## [2.5.0] - 2026-10-19

- Maintenance release, no functional change.

## [2.4.3] - 2026-10-19

### Fixed

- A device just created in Gladys is published once instead of twice (first poll, then the
  creation event): fewer writes on the Gladys database while devices are being added.
- The troubleshooting section explains "SQLITE_BUSY: database is locked" when adding a device
  (a Gladys database error: click Create again).

## [2.4.2] - 2026-10-18

- Maintenance release, no functional change.

## [2.4.1] - 2026-10-18

- Maintenance release, no functional change.

## [2.4.0] - 2026-10-13

### Added

- German and Spanish translations (configuration screen, messages, widgets, documentation).

### Fixed

- The English documentation names the Gladys screens as the Gladys interface does.

## [2.3.0] - 2026-10-12

### Added

- "House to measure presence from": pick one of your Gladys houses in the Configuration screen; its position wins over the typed home coordinates. A deleted house, or one never placed on the map, is reported in the Configuration screen (never taken as the position 0, 0) and the typed coordinates are used meanwhile. Requires Gladys 5.2.0.

### Changed

- `@gladysassistant/integration-sdk` updated to 0.15.0.
- The Gladys houses are read through the SDK (`getHouses`) instead of hand-made requests.
- Unchanged values are now skipped by the SDK's `publishChangedStates` (same rules: re-sent every 30 minutes, and in full when a device is created).

## [2.2.3] - 2026-10-08

- Maintenance release, no functional change.

## [2.2.2] - 2026-10-08

- Maintenance release, no functional change.

## [2.2.1] - 2026-10-08

### Fixed

- A sign-in that fails at startup because of the network or an Apple outage is now retried on its own (after 1, 5, 15, then every 30 minutes) instead of leaving the integration idle until "Test the iCloud connection"; the Configuration screen says when the next attempt is due.
- While Find My keeps failing, it is asked less and less often (1, 2, 4, 8… minutes, up to 30 minutes or the configured interval) instead of on every Gladys tick.
- A session Find My keeps refusing triggers at most one full password sign-in every 15 minutes, so the Apple account is not put at risk of being locked.
- A server error (HTTP 5xx) from Apple's sign-in service is treated as an outage: the saved session is kept instead of being replaced by a full sign-in.
- Ringing a device or showing a message on it right after the iCloud session expired now signs in again and goes through, like a refresh does.

### Changed

- Node.js 22 or later is required to run the integration outside its Docker image.
- The Docker image installs exactly the locked dependencies and leaves no npm cache behind.

## [2.2.0] - 2026-10-07

### Fixed

- A WebSocket reconnection while iCloud does not answer no longer stops the container (the `connected` handler never rejects any more).

### Changed

- Pull requests run the store admission checks; Dependabot keeps dependencies and actions up to date.

## [2.1.0] - 2026-10-06

### Added

- `SECURITY.md`: how to report a vulnerability.
- `CHANGELOG.md`, rebuilt from the release history.
- `CLAUDE.md`: guide for contributors and coding agents (commands, architecture, invariants).

### Changed

- Development dependencies updated to their latest versions (ESLint 10.12, Prettier 3.9.9, globals 17.13).

### Fixed

- The home coordinates pre-filled from the Gladys house are no longer written to the logs: they are personal data.

## [2.0.0] - 2026-09-23

### Added

- Dashboard widgets, scene triggers and scene actions for Gladys 5.1

## [1.0.10] - 2026-09-20

### Fixed

- Sign in again for real when Find My rejects the session

## [1.0.9] - 2026-09-19

### Fixed

- Stop the charging state from staying empty in Gladys

## [1.0.8] - 2026-09-19

### Added

- Bring the charging state back, outside the battery category

## [1.0.7] - 2026-09-19

### Fixed

- Stop the integration from freezing its values in silence

## [1.0.6] - 2026-09-19

### Fixed

- Drop the charging feature that fired a daily false low-battery alert

## [1.0.5] - 2026-09-12

### Fixed

- Stop publishing the fake 0% battery Apple sends for unreachable devices

## [1.0.4] - 2026-09-04

### Fixed

- Make the ring feature a real push button, not an on/off switch

## [1.0.3] - 2026-09-04

### Added

- Ring a device from the dashboard, and fix the store cover image

## [1.0.2] - 2026-09-03

### Fixed

- Read the Find My accessory lists, and say why AirTags never appear
- Drop the AirTag promise from the store image

## [1.0.1] - 2026-09-03

First public release.

### Added

- Apple Device Tracker external integration for Gladys
- Pre-fill the home coordinates from the Gladys house

### Changed

- Send a poll frequency Gladys accepts on published devices

### Fixed

- Allow decimal home coordinates and refresh the cover image
- Drop the unsupported "step" key from the manifest
- Ask Gladys for the house position, and Apple for the 2FA code
- Ask Apple for the 2FA code with a method it accepts
- Declare min/max on every feature and drop the unnamed one
- Keep publishing values so Gladys stops saying "no recent value"
- Publish the values of a device as soon as it is created
- Publish the location features again, and refresh on time

[Unreleased]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.7.7...HEAD
[2.7.7]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.7.6...v2.7.7
[2.7.6]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.7.5...v2.7.6
[2.7.5]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.7.4...v2.7.5
[2.7.4]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.7.3...v2.7.4
[2.7.3]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.7.2...v2.7.3
[2.7.2]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.7.1...v2.7.2
[2.7.1]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.7.0...v2.7.1
[2.7.0]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.6.4...v2.7.0
[2.6.4]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.6.3...v2.6.4
[2.6.3]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.6.2...v2.6.3
[2.6.2]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.6.1...v2.6.2
[2.6.1]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.6.0...v2.6.1
[2.6.0]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.5.1...v2.6.0
[2.5.1]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.5.0...v2.5.1
[2.5.0]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.4.3...v2.5.0
[2.4.3]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.4.2...v2.4.3
[2.4.2]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.4.1...v2.4.2
[2.4.1]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.4.0...v2.4.1
[2.4.0]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.3.0...v2.4.0
[2.3.0]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.2.3...v2.3.0
[2.2.3]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.2.2...v2.2.3
[2.2.2]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.2.1...v2.2.2
[2.2.1]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.2.0...v2.2.1
[2.2.0]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.1.0...v2.2.0
[2.1.0]: https://github.com/prohand/gladys-appledevicetracker/compare/v2.0.0...v2.1.0
[2.0.0]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.10...v2.0.0
[1.0.10]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.9...v1.0.10
[1.0.9]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.8...v1.0.9
[1.0.8]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.7...v1.0.8
[1.0.7]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.6...v1.0.7
[1.0.6]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.5...v1.0.6
[1.0.5]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/prohand/gladys-appledevicetracker/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/prohand/gladys-appledevicetracker/releases/tag/v1.0.1
