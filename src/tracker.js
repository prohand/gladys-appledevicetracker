// -----------------------------------------------------------------------------
// The integration's brain: it owns the iCloud client, the device cache and the
// publication to Gladys.
//
// It exists because Gladys polls PER DEVICE while Find My answers for ALL
// devices in one call: polling five iPhones must not mean five calls to Apple
// every cycle. `refresh()` therefore de-duplicates — a call younger than the
// configured interval is reused, and concurrent calls share the same in-flight
// request. That cache is also what makes the configured interval real: Gladys
// cannot tick slower than once a minute, so a 300 s setting means four ticks
// out of five are answered from memory.
// -----------------------------------------------------------------------------

import { createLogger } from '@gladysassistant/integration-sdk';
import {
  AuthenticationError,
  ICloudClient,
  ICloudUnavailableError,
  LOGIN_STATUS,
  SessionExpiredError,
} from './icloud/client.js';
import {
  FEATURE,
  buildDiscoveredDevices,
  buildStates,
  deviceExternalId,
  featureExternalId,
  findAppleDeviceByExternalId,
  normalizeAppleDevices,
  summarizeDevice,
} from './devices/index.js';
import { SCENE_TRIGGER, presenceEventData } from './scenes.js';
import { WIDGET } from './widgets.js';

// The logger of a tracker used alone (one account), and of the main account.
const logger = createLogger({ name: 'tracker' });

// Never call Apple more often than this, whatever Gladys asks: Find My is rate
// limited on their side, and a fleet of devices all polling at once would hit it.
const MIN_REFRESH_INTERVAL_MS = 30_000;

// Gladys ticks at most once a minute (its poll_frequency enum stops there), so
// the configured interval is enforced HERE: a tick landing a few seconds early
// must still refresh, otherwise a 300 s interval would drift to 360 s.
const POLL_TOLERANCE_MS = 5_000;

// Gladys marks a value as outdated when nothing has been published for it for a
// while (48 h by default, less if the user lowered the setting) and then shows
// "no recent value" instead of the value. A device that does not move publishes
// nothing — same position, same battery — so every value is re-published at
// least this often, even unchanged, to keep it alive on the dashboard.
const STATE_HEARTBEAT_MS = 30 * 60 * 1000;

// How many refreshes in a row must fail before the Configuration screen says
// the integration is broken. Apple answers 503 now and then, and a single miss
// is invisible to the user (the next tick fixes it): only a streak means the
// values on the dashboard have really stopped moving.
const UNHEALTHY_AFTER_FAILURES = 3;

// A refresh that failed is not retried on every Gladys tick: Find My being down
// for an hour used to mean sixty calls to Apple, and a session Apple keeps
// refusing sixty full sign-ins. The wait doubles with each failure in a row,
// from one tick, up to the configured interval or this cap, whichever is longer.
const FAILURE_BACKOFF_BASE_MS = 60_000;
const FAILURE_BACKOFF_MAX_MS = 30 * 60 * 1000;

// A full password sign-in (SRP) is what Apple counts when it locks an account
// after too many attempts. A session that Find My refuses again right after a
// fresh sign-in will not be fixed by another one a minute later: at most one
// forced sign-in per this window, whatever the refresh loop and the buttons ask.
const MIN_FULL_SIGN_IN_INTERVAL_MS = 15 * 60 * 1000;

// Gladys polls a device it just created (should_poll) BEFORE it announces the
// creation, so the first poll already gave the new device all its values. The
// `device-created` event that follows within this window would publish the
// same values a second time: one more burst of writes on the SQLite database
// of Gladys, while the user is adding the next device from the Discover tab
// (where "SQLITE_BUSY: database is locked" was reported).
const FIRST_POLL_COVERS_CREATION_MS = 60_000;

// When the sign-in at startup fails for a reason that is not the account's
// (network not up yet when the container starts, Apple answering 503), the
// integration tries again on its own after these delays — the last one repeats.
// Without it, nothing was armed and the integration stayed dead until the user
// pressed "Test the iCloud connection". The delays keep growing up to two
// hours: Apple's sign-in server also answers 503 for hours when it limits the
// sign-ins of an account or a network, and a new attempt every 30 min all day
// (48 sign-ins) does nothing to lift that limit.
const START_RETRY_DELAYS_MS = [1, 5, 15, 30, 60, 120].map((minutes) => minutes * 60 * 1000);

// The retry state is saved in the Gladys config, so a restart of the container
// (an update, a reboot) neither calls Apple at once nor starts the delays again
// from 1 min. A state older than this is forgotten: a day later, the next
// failure is a new outage.
const START_RETRY_MEMORY_MS = 24 * 60 * 60 * 1000;

/**
 * May a failed sign-in be retried later without the user doing anything?
 *
 * Yes for an outage (network error, timeout, Apple 5xx). No when Apple gave a
 * verdict on the account — credentials refused, a two-factor code required, no
 * Find My service: retrying those only piles up failed attempts on the account.
 *
 * @param {Error} err what login() threw
 */
export function isTransientSignInFailure(err) {
  return !(err instanceof AuthenticationError) && !(err instanceof SessionExpiredError);
}

// A dashboard is considered stale when nothing has been refreshed for three
// intervals — never less than this, so a 60 s interval does not raise an alarm
// on a two-minute hiccup.
const STALE_MIN_MS = 15 * 60 * 1000;

export const TRACKER_STATUS = {
  DISCONNECTED: 'disconnected',
  CONNECTED: 'connected',
  TWO_FACTOR_REQUIRED: '2fa_required',
};

/**
 * Is the integration still doing its job — i.e. still updating the values?
 *
 * The iCloud session is the part that breaks in real life: Apple invalidates it
 * after a while, and when the trust token has expired too it asks for a NEW
 * two-factor code. The tracker then leaves the CONNECTED state, every later
 * refresh returns immediately, and the dashboard keeps showing the last values
 * for ever — with the Configuration screen still green, since nothing ever told
 * Gladys otherwise. These codes are that missing channel: the tracker reports
 * them and index.js turns them into the connection status the user sees.
 */
export const TRACKER_HEALTH = {
  OK: 'ok',
  TWO_FACTOR_REQUIRED: '2fa_required',
  UNREACHABLE: 'unreachable',
  STALE: 'stale',
};

export class AppleDeviceTracker {
  /**
   * @param {object} gladys the SDK instance
   * @param {{ createClient?: Function, now?: () => number, setTimeout?: Function,
   *   clearTimeout?: Function, sessionKey?: string, fleet?: object,
   *   logger?: object }} [deps] injected in tests; `sessionKey`, `fleet` and
   *   `logger` are set by the TrackerFleet (src/fleet.js) when several iCloud
   *   accounts are read side by side
   */
  constructor(gladys, deps = {}) {
    this.gladys = gladys;
    /** The config key the iCloud session of this account is saved under. */
    this.sessionKey = deps.sessionKey ?? 'icloud_session';
    this.retryKey = deps.retryKey ?? 'signin_retry';
    /**
     * The trackers of the other accounts, when there are several: the catalog,
     * the device ownership and the "devices at home" count span all of them.
     */
    this.fleet = deps.fleet ?? null;
    this.logger = deps.logger ?? logger;
    this.createClient = deps.createClient ?? ((options) => new ICloudClient(options));
    this.now = deps.now ?? (() => Date.now());
    this.setTimeout = deps.setTimeout ?? setTimeout;
    this.clearTimeout = deps.clearTimeout ?? clearTimeout;
    /** `(code, error) => Promise`, set by index.js: see TRACKER_HEALTH. */
    this.onHealth = deps.onHealth ?? null;
    /**
     * `() => Promise`, set by index.js: what a scheduled sign-in retry runs (the
     * whole initialization, so the catalog and the connection status follow).
     * Defaults to start() with the last configuration.
     */
    this.onStartRetry = deps.onStartRetry ?? null;

    this.config = null;
    this.client = null;
    this.status = TRACKER_STATUS.DISCONNECTED;

    /** @type {object[]} last devices reported by Find My, normalized */
    this.devices = [];
    /** Presence per Apple device id, feeding the hysteresis. */
    this.presence = new Map();
    /** Last position Apple gave us per device id (see keepLastKnownLocations). */
    this.lastLocations = new Map();
    /** Last battery Apple gave us per device id (see keepLastKnownBattery). */
    this.lastBatteries = new Map();
    /** Apple device ids whose states must be published again, unchanged or not. */
    this.pendingFullPublish = new Set();
    /** Gladys external_ids already polled, to spot a device the user just created. */
    this.polledDevices = new Set();
    /** When the first poll of a device published it in full, per Gladys external_id. */
    this.servedByFirstPoll = new Map();
    /** Feature external_ids Gladys does not hold, already reported (see publishStates). */
    this.missingFeatures = new Set();
    /** Apple device ids whose missing charging state was already reported. */
    this.chargingGapsReported = new Set();

    this.lastRefreshAt = 0;
    this.inflightRefresh = null;
    /** Last health reported, so the same news is not pushed on every tick. */
    this.health = null;
    /** Refreshes that failed in a row (see UNHEALTHY_AFTER_FAILURES). */
    this.failedRefreshes = 0;
    /** No scheduled refresh before this time, after failures (see FAILURE_BACKOFF_*). */
    this.retryNotBefore = 0;
    /** When the last forced full sign-in was attempted (see MIN_FULL_SIGN_IN_INTERVAL_MS). */
    this.lastFullSignInAt = 0;
    /** A forced sign-in in flight, shared by everything that hit an expired session. */
    this.inflightSignIn = null;
    /** Handle of the next sign-in retry after a startup failure (see START_RETRY_DELAYS_MS). */
    this.startRetryTimer = null;
    /** Startup sign-ins that failed in a row, to pick the next delay. */
    this.startRetries = 0;
    /** Delay of the retry scheduled by the last failed start(), in ms (null: none). */
    this.startRetryDelay = null;
    /** When the next automatic sign-in is due (epoch ms, null: none). */
    this.nextStartAttemptAt = null;
    /** Why the last startup sign-in failed, shown while waiting for the next one. */
    this.lastStartError = null;
    /** The saved retry state was read (once per process: see restoreStartRetry). */
    this.startRetryRestored = false;
    /** The retry timer fired: the start() it runs is the attempt that was due. */
    this.startRetryDue = false;
    /** A non-empty retry state is saved in the Gladys config. */
    this.startRetrySaved = false;
    /** Handle of the integration's own refresh loop (see startPolling). */
    this.pollTimer = null;
    /** Signature of the device list, to re-publish only when it changes. */
    this.deviceSignature = null;
    /** Scene events Gladys refused, already reported (see publishSceneEvent). */
    this.sceneEventsRefused = false;
  }

  /**
   * Change the status, and fire the `sign_in_required` scene trigger when
   * iCloud starts asking for a code.
   *
   * On the transition only: the refresh loop runs into the same wall on every
   * tick, and one scene per tick ("iCloud needs a code!") would be spam.
   *
   * @param {string} status one of TRACKER_STATUS
   */
  async setStatus(status) {
    const previous = this.status;
    this.status = status;
    if (status === TRACKER_STATUS.TWO_FACTOR_REQUIRED && previous !== status) {
      await this.publishSceneEvent(SCENE_TRIGGER.SIGN_IN_REQUIRED, {});
    }
  }

  /**
   * Sign in to iCloud, then publish the devices when it worked.
   *
   * @param {object} config the config of this account
   * @param {{ manual?: boolean }} [options] `manual`: the user pressed a button
   *   and expects a sign-in now. Otherwise (startup, Gladys reconnected), a
   *   sign-in still waiting after an outage keeps waiting: restarting the
   *   container must not be one more attempt at Apple.
   */
  async start(config, { manual = false } = {}) {
    this.config = config;
    this.restoreStartRetry(config);
    const due = manual || this.startRetryDue;
    this.startRetryDue = false;
    const wait = (this.nextStartAttemptAt ?? 0) - this.now();
    if (!due && wait > 0) {
      const reason = this.lastStartError ?? 'iCloud sign-in is unavailable';
      this.armStartRetry(wait);
      this.logger.warn(
        `Signing in to iCloud failed before (${reason}): ` +
          `next attempt in ${this.startRetryMinutes} min`,
      );
      throw new ICloudUnavailableError(reason);
    }
    // This start IS the attempt a pending retry was waiting for.
    this.cancelStartRetry();

    let session = {};
    if (config.icloud_session) {
      try {
        session = JSON.parse(config.icloud_session);
      } catch {
        this.logger.warn('The saved iCloud session is unreadable, signing in from scratch');
      }
    }

    this.client = this.createClient({
      appleId: config.apple_id,
      password: config.apple_password,
      session,
      onSessionChange: (updated) => this.saveSession(updated),
    });

    let result;
    try {
      result = await this.client.login();
    } catch (err) {
      if (isTransientSignInFailure(err)) {
        await this.scheduleStartRetry(err);
      }
      throw err;
    }
    await this.clearStartRetry();
    if (result === LOGIN_STATUS.TWO_FACTOR_REQUIRED) {
      await this.setStatus(TRACKER_STATUS.TWO_FACTOR_REQUIRED);
      return this.status;
    }

    await this.setStatus(TRACKER_STATUS.CONNECTED);
    try {
      await this.refresh({ force: true });
    } catch (err) {
      // The sign-in worked, so the account is fine and a later tick may well
      // succeed (Apple hiccup, network down while the container started). The
      // loop has to be armed BEFORE giving the error back, otherwise a single
      // bad first call left the integration silent until the next restart.
      if (this.status !== TRACKER_STATUS.TWO_FACTOR_REQUIRED) {
        this.startPolling();
      }
      throw err;
    }
    this.startPolling();
    return this.status;
  }

  /**
   * Try the sign-in again later, after a startup that failed on an outage.
   *
   * @param {Error} err why the sign-in failed, for the logs
   */
  async scheduleStartRetry(err) {
    const delay =
      START_RETRY_DELAYS_MS[Math.min(this.startRetries, START_RETRY_DELAYS_MS.length - 1)];
    this.startRetries += 1;
    this.nextStartAttemptAt = this.now() + delay;
    this.lastStartError = err.message;
    this.armStartRetry(delay);
    this.logger.warn(
      `Signing in to iCloud failed (${err.message}): next attempt in ${delay / 60000} min`,
    );
    await this.saveStartRetry();
  }

  /** Arm the retry timer, replacing any pending one. */
  armStartRetry(delay) {
    this.cancelStartRetry();
    this.startRetryDelay = delay;
    this.startRetryTimer = this.setTimeout(() => this.runStartRetry(), delay);
    // A timer must never be the reason the process stays alive.
    this.startRetryTimer?.unref?.();
  }

  /** The scheduled retry itself; never rejects (it runs from a timer). */
  async runStartRetry() {
    this.startRetryTimer = null;
    this.startRetryDelay = null;
    this.startRetryDue = true;
    try {
      await (this.onStartRetry ? this.onStartRetry() : this.start(this.config));
    } catch (err) {
      // start() has already scheduled the next attempt when it is worth one.
      this.logger.error('Signing in to iCloud failed again', err);
    } finally {
      // Not consumed when the initialization did not reach start() (account
      // already signed in, credentials emptied): it must not let a later
      // start skip its wait.
      this.startRetryDue = false;
    }
  }

  /**
   * Pick up the retry state a previous run of the container saved, once: after
   * that, the state in memory is the reference.
   */
  restoreStartRetry(config) {
    if (this.startRetryRestored) {
      return;
    }
    this.startRetryRestored = true;
    // Even unusable (expired, unreadable), it is erased by the next success.
    this.startRetrySaved = Boolean(config.signin_retry);
    let saved;
    try {
      saved = config.signin_retry ? JSON.parse(config.signin_retry) : null;
    } catch {
      saved = null;
    }
    const failures = Number(saved?.failures);
    const nextAttemptAt = Number(saved?.nextAttemptAt);
    if (
      !Number.isInteger(failures) ||
      failures < 1 ||
      !Number.isFinite(nextAttemptAt) ||
      this.now() - nextAttemptAt > START_RETRY_MEMORY_MS
    ) {
      return;
    }
    // Never wait longer than the longest delay: a clock that jumped back must
    // not leave the integration asleep for days.
    const longest = START_RETRY_DELAYS_MS.at(-1);
    this.startRetries = failures;
    this.nextStartAttemptAt = Math.min(nextAttemptAt, this.now() + longest);
    this.lastStartError = typeof saved.error === 'string' ? saved.error : null;
  }

  /** Save the retry state in the Gladys config; never rejects. */
  async saveStartRetry() {
    const serialized = this.nextStartAttemptAt
      ? JSON.stringify({
          failures: this.startRetries,
          nextAttemptAt: this.nextStartAttemptAt,
          error: this.lastStartError,
        })
      : '';
    // The config object is NOT updated: the saved state is only read once per
    // process (restoreStartRetry), and the object can be shared.
    this.startRetrySaved = serialized !== '';
    try {
      await this.gladys.setConfig({ [this.retryKey]: serialized });
    } catch (err) {
      this.logger.warn(`Could not save the sign-in retry state: ${err.message}`);
    }
  }

  /** A sign-in worked, or the session is forgotten: no retry is pending any more. */
  async clearStartRetry() {
    // A session forgotten before the first start() has not read the saved
    // state yet: it must be erased too, or the next start would wait for it.
    const unread = !this.startRetryRestored && Boolean(this.config?.signin_retry);
    const hadState = this.startRetries > 0 || this.nextStartAttemptAt !== null;
    this.startRetryRestored = true;
    this.startRetries = 0;
    this.nextStartAttemptAt = null;
    this.lastStartError = null;
    if (unread || hadState || this.startRetrySaved) {
      await this.saveStartRetry();
    }
  }

  /** Drop the pending sign-in retry, if any. */
  cancelStartRetry() {
    if (this.startRetryTimer) {
      this.clearTimeout(this.startRetryTimer);
      this.startRetryTimer = null;
    }
    this.startRetryDelay = null;
  }

  /** Minutes until the next automatic sign-in attempt, or null when none is due. */
  get startRetryMinutes() {
    // Rounded up: a wait resumed after a restart is not a whole number of minutes.
    return this.startRetryTimer && this.startRetryDelay
      ? Math.ceil(this.startRetryDelay / 60000)
      : null;
  }

  /** Stop every timer of the tracker (shutdown). */
  stop() {
    this.stopPolling();
    this.cancelStartRetry();
  }

  /**
   * The integration's OWN refresh loop.
   *
   * Gladys polls the devices it has created, and that used to be the only clock
   * here — so nothing was ever refreshed while no device existed yet, and a
   * Gladys that stops polling (a device the user never created, a scheduler
   * that skipped it) meant a dashboard frozen forever. The loop below is that
   * clock: `refresh()` still de-duplicates, so a tick landing on top of a
   * Gladys poll costs nothing.
   */
  startPolling() {
    this.stopPolling();
    const interval = Math.max(MIN_REFRESH_INTERVAL_MS, this.config.poll_frequency * 1000);
    this.pollTimer = setInterval(() => {
      this.tick().catch((err) => this.logger.error('Scheduled refresh failed', err));
    }, interval);
    // A timer must never be the reason the process stays alive.
    this.pollTimer.unref?.();
  }

  /**
   * One tick of that loop: refresh, and check the dashboard is still alive.
   *
   * The staleness check is the safety net under every reason a refresh can stop
   * happening — a session Apple will not renew without a new code, a Find My
   * that has been failing for an hour, a refresh that never came back. Values
   * that stopped being updated must never be a silent state: the user is told,
   * in the Configuration screen, instead of being left to notice on their own
   * that their phone has been "at home" since Tuesday.
   */
  async tick() {
    // Only when nothing more precise has been reported: a refresh that already
    // said "Apple wants a new code" must not have its message replaced by a
    // vaguer one on the next tick.
    const unnoticed = this.health === null || this.health === TRACKER_HEALTH.OK;
    const staleAfter = Math.max(STALE_MIN_MS, 3 * this.config.poll_frequency * 1000);
    if (unnoticed && this.lastRefreshAt > 0 && this.now() - this.lastRefreshAt > staleAfter) {
      await this.reportHealth(TRACKER_HEALTH.STALE);
    }
    await this.refresh();
  }

  /**
   * Report a change of health to the caller (index.js owns setConnectionStatus).
   *
   * Only a CHANGE is reported: the loop ticks every `poll_frequency` seconds and
   * Gladys has no use for the same "still broken" message every minute. Errors
   * raised by the report itself are swallowed on purpose — failing to TELL the
   * user about a problem must not become a second problem.
   *
   * @param {string} code one of TRACKER_HEALTH
   * @param {Error|null} [error] what went wrong, for the logs
   */
  async reportHealth(code, error = null) {
    if (code === this.health) {
      return;
    }
    this.health = code;
    if (!this.onHealth) {
      return;
    }
    try {
      await this.onHealth(code, error);
    } catch (err) {
      this.logger.error('Reporting the integration health failed', err);
    }
  }

  /** Stop the refresh loop (sign-out, or before re-arming it). */
  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  /** Persist the iCloud session in the integration config (key outside the schema). */
  async saveSession(session) {
    const serialized = JSON.stringify(session);
    if (this.config) {
      this.config.icloud_session = serialized;
    }
    await this.gladys.setConfig({ [this.sessionKey]: serialized });
  }

  /** Apply a config change that does not require signing in again. */
  updateConfig(config) {
    const previousFrequency = this.config?.poll_frequency;
    this.config = config;
    // The user moved the interval: the loop must tick at the new pace.
    if (this.pollTimer && previousFrequency !== config.poll_frequency) {
      this.startPolling();
    }
  }

  /** True once a sign-in has been attempted: the client can talk to Apple. */
  hasClient() {
    return this.client !== null;
  }

  /** Where Apple sent the two-factor code, to tell the user where to look. */
  get twoFactorTarget() {
    return this.client?.twoFactorTarget ?? null;
  }

  /** Why Apple sent nothing, when it did not. */
  get twoFactorError() {
    return this.client?.twoFactorError ?? null;
  }

  /**
   * Ask Apple to send the two-factor code again (a new sign-in attempt when
   * Apple refuses: see `ICloudClient.resendSecurityCode`).
   *
   * @param {{ preferSms?: boolean }} [options] force the SMS route
   * @returns {Promise<object|null>} where the code was sent, or null when the
   *   new sign-in attempt needed no code: the tracker is then connected
   */
  async requestSecurityCode(options = {}) {
    if (!this.client) {
      throw new Error('Not signed in to iCloud yet');
    }
    const target = await this.client.resendSecurityCode(options);
    // The mode (and the phone id) drive the endpoint validating the code: keep
    // them across a restart of the container.
    await this.client.saveSession();
    if (target === null && this.client.isAuthenticated()) {
      this.lastFullSignInAt = this.now();
      this.retryNotBefore = 0;
      await this.setStatus(TRACKER_STATUS.CONNECTED);
      await this.refresh({ force: true });
      this.startPolling();
    }
    return target;
  }

  /** Validate the two-factor code the user typed in the Configuration screen. */
  async submitSecurityCode(code) {
    if (!this.client) {
      throw new Error('Not signed in to iCloud yet');
    }
    await this.client.submitSecurityCode(code);
    // A brand-new session: whatever was refused before is not this one.
    this.lastFullSignInAt = 0;
    this.retryNotBefore = 0;
    await this.setStatus(TRACKER_STATUS.CONNECTED);
    await this.refresh({ force: true });
    this.startPolling();
    return this.devices.length;
  }

  /** Drop the saved session, so the next start() runs a full sign-in. */
  async forgetSession() {
    this.stopPolling();
    this.cancelStartRetry();
    await this.clearStartRetry();
    if (this.client) {
      await this.client.forgetSession();
    }
    this.status = TRACKER_STATUS.DISCONNECTED;
    this.devices = [];
    this.presence.clear();
    this.lastLocations.clear();
    this.lastBatteries.clear();
    // The values the SDK remembers belong to this account's devices: a new
    // sign-in must publish everything again.
    this.gladys.forgetPublishedStates();
    this.pendingFullPublish.clear();
    this.polledDevices.clear();
    this.missingFeatures.clear();
    this.chargingGapsReported.clear();
    this.lastRefreshAt = 0;
    this.deviceSignature = null;
    this.health = null;
    this.failedRefreshes = 0;
    this.retryNotBefore = 0;
    this.lastFullSignInAt = 0;
  }

  isConnected() {
    return this.status === TRACKER_STATUS.CONNECTED;
  }

  /**
   * The user just created one of the discovered devices in Gladys: give it its
   * values NOW.
   *
   * Discovered devices only become real devices when the user adds them, and
   * the host API silently drops the states of a feature that does not exist
   * yet: everything published before that add is lost, and the dedup in
   * `publishStates` would then keep quiet until a value moves — the device
   * would sit on the dashboard with no value at all for hours. So its states
   * are published again, from the cache when it is still fresh.
   *
   * Called both from the `device-created` event (immediate) and from the first
   * poll of a device (the catch-up path, for a creation we did not hear about:
   * container restarted, WebSocket down at that moment).
   *
   * @param {string} externalId the Gladys external_id of the created device
   * @param {{ force?: boolean }} [options] `force` republishes even for a device
   *   already known: the `device-created` event is the user creating it AGAIN
   *   (deleted then re-added, which is how a device picks up a change in its
   *   feature list), and its brand-new features hold no value at all. Without
   *   it, the guard below took that event for a duplicate and the device stayed
   *   empty on the dashboard until a value moved — up to half an hour.
   */
  async deviceCreated(externalId, { force = false } = {}) {
    if (!externalId || (!force && this.polledDevices.has(externalId))) {
      return;
    }
    if (force && this.firstPollCoversCreation(externalId)) {
      this.logger.debug(`Device ${externalId} already got its values from its first poll`);
      return;
    }
    if (!this.isConnected() && !this.findByExternalId(externalId)) {
      // Not signed in yet (Apple down, a code awaited): the list is empty
      // because nothing was read, not because the device left Find My. No
      // warning on every first poll, and the catch-up stays due: the next poll
      // after the sign-in publishes the device.
      this.logger.debug(`Device ${externalId} waits for the iCloud sign-in`);
      return;
    }
    this.polledDevices.add(externalId);

    let device = this.findByExternalId(externalId);
    if (!device && this.isConnected()) {
      // Gladys knows a device our cache does not: ask Apple before giving up.
      await this.refresh({ force: true });
      device = this.findByExternalId(externalId);
    }
    if (!device) {
      this.logger.warn(`Device ${externalId} is not in the Find My list: no state to publish`);
      return;
    }

    this.pendingFullPublish.add(device.id);
    await this.publishStates();
    if (!force) {
      this.servedByFirstPoll.set(externalId, this.now());
    }
  }

  /**
   * Did the first poll of this device just publish it in full? Asked once per
   * creation event: a later one (deleted then added again) publishes as usual.
   *
   * @param {string} externalId the Gladys external_id of the created device
   */
  firstPollCoversCreation(externalId) {
    const servedAt = this.servedByFirstPoll.get(externalId);
    this.servedByFirstPoll.delete(externalId);
    return servedAt !== undefined && this.now() - servedAt < FIRST_POLL_COVERS_CREATION_MS;
  }

  /**
   * The user deleted one of our devices in Gladys: forget everything we knew
   * about it.
   *
   * Its features are gone, so the values remembered for them are stale — and
   * they are exactly what would make a device created again under the same
   * external_id look "already published" to the dedup below. The SDK already
   * forgets them when Gladys announces the deletion; doing it here too keeps
   * this method complete on its own.
   *
   * @param {string} externalId the Gladys external_id of the deleted device
   */
  forgetDevice(externalId) {
    if (!externalId) {
      return;
    }
    this.polledDevices.delete(externalId);
    this.servedByFirstPoll.delete(externalId);
    // Feature external_ids are the device one, plus the feature key.
    this.gladys.forgetPublishedStates(externalId);
  }

  /**
   * Publish the states of every device the user has ALREADY created in Gladys,
   * unchanged or not.
   *
   * Runs on each (re)connection to Gladys: a device created while the container
   * was down (or while the WebSocket was) never triggered `deviceCreated`, and
   * the values published before it existed were dropped by the host. The SDK
   * keeps the list of real devices up to date (`gladys.devices`, refreshed on
   * every reconnection), so it tells us exactly which ones to serve.
   */
  async resync() {
    // Straight from the host, not from the cache: this list is also what tells
    // `publishStates` which features really exist (see featureExists), and a
    // device the user updated while we were disconnected must not be judged on
    // the feature list of a previous connection.
    try {
      await this.gladys.getDevices();
    } catch (err) {
      this.logger.warn(`Reading the devices created in Gladys failed: ${err.message}`);
    }

    const known = Array.isArray(this.gladys.devices) ? this.gladys.devices : [];
    for (const gladysDevice of known) {
      const device = this.findByExternalId(gladysDevice.external_id);
      if (device) {
        this.polledDevices.add(gladysDevice.external_id);
        this.pendingFullPublish.add(device.id);
      }
    }
    await this.publishStates();
  }

  /**
   * Gladys polls ONE device: refresh like any other tick, but treat the first
   * poll of a device as the moment the user created it in Gladys.
   *
   * @param {string} externalId the Gladys external_id of the polled device
   */
  async pollDevice(externalId) {
    await this.deviceCreated(externalId);
    return this.refresh();
  }

  /**
   * Refresh every device from Find My and publish what changed.
   *
   * @param {{ force?: boolean }} [options] force skips the freshness check
   */
  async refresh({ force = false } = {}) {
    if (!this.client || !this.isConnected()) {
      // Nothing will be refreshed in this state and the values are about to go
      // stale: report it rather than tick in silence for ever.
      if (this.status === TRACKER_STATUS.TWO_FACTOR_REQUIRED) {
        await this.reportHealth(TRACKER_HEALTH.TWO_FACTOR_REQUIRED);
      }
      return this.devices;
    }

    // A refresh already running: join it instead of calling Apple twice.
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }

    const maxAge = Math.max(
      MIN_REFRESH_INTERVAL_MS,
      this.config.poll_frequency * 1000 - POLL_TOLERANCE_MS,
    );
    if (!force && this.now() - this.lastRefreshAt < maxAge) {
      return this.devices;
    }
    // Failing: wait out the backoff. A forced refresh (a button, a scan) still
    // goes through — the user asked, and the sign-in guard below protects the
    // account whatever happens.
    if (!force && this.now() < this.retryNotBefore) {
      return this.devices;
    }

    this.inflightRefresh = this.doRefresh();
    try {
      const devices = await this.inflightRefresh;
      this.failedRefreshes = 0;
      this.retryNotBefore = 0;
      await this.reportHealth(TRACKER_HEALTH.OK);
      return devices;
    } catch (err) {
      this.failedRefreshes += 1;
      this.retryNotBefore = this.now() + this.failureBackoffMs();
      if (this.status === TRACKER_STATUS.TWO_FACTOR_REQUIRED) {
        // Apple wants a new code: no amount of retrying will fix this one, only
        // the user can, so the Configuration screen has to say it.
        await this.reportHealth(TRACKER_HEALTH.TWO_FACTOR_REQUIRED, err);
      } else if (this.failedRefreshes >= UNHEALTHY_AFTER_FAILURES) {
        await this.reportHealth(TRACKER_HEALTH.UNREACHABLE, err);
      }
      throw err;
    } finally {
      this.inflightRefresh = null;
    }
  }

  /**
   * How long to wait before the next scheduled refresh, after
   * `failedRefreshes` failures in a row: one tick, then twice as long each time,
   * capped at the configured interval or FAILURE_BACKOFF_MAX_MS, whichever is
   * longer. The tolerance keeps a tick landing a little early from being
   * skipped.
   */
  failureBackoffMs() {
    const cap = Math.max(FAILURE_BACKOFF_MAX_MS, this.config.poll_frequency * 1000);
    const wait = Math.min(cap, FAILURE_BACKOFF_BASE_MS * 2 ** (this.failedRefreshes - 1));
    return wait - POLL_TOLERANCE_MS;
  }

  /**
   * Run one call to Find My, renewing the session once if Apple says it expired.
   *
   * Only while connected: a call refused because the tracker is waiting for a
   * two-factor code must not start a sign-in that would ask Apple for one more.
   *
   * @param {() => Promise<any>} call the call to Apple
   */
  async withSessionRenewal(call) {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof SessionExpiredError) || !this.isConnected()) {
        throw err;
      }
      await this.renewSession(err);
      return call();
    }
  }

  /**
   * Sign in again from scratch, after Find My refused the session.
   *
   * `force` is what makes this work. Apple keeps renewing the session on its
   * sign-in endpoint for a while AFTER Find My stopped accepting it, so a plain
   * login() answered "signed in with the saved session" and the retry hit the
   * very same rejection — the integration reported "connection failed" and
   * never came back.
   *
   * At most one such sign-in per MIN_FULL_SIGN_IN_INTERVAL_MS, and concurrent
   * callers (a refresh and a ring) share it: a Find My that keeps answering 450
   * used to cost a full password sign-in every minute.
   *
   * @param {Error} cause the refusal that triggered it
   */
  async renewSession(cause) {
    if (this.inflightSignIn) {
      return this.inflightSignIn;
    }
    const since = this.now() - this.lastFullSignInAt;
    if (this.lastFullSignInAt > 0 && since < MIN_FULL_SIGN_IN_INTERVAL_MS) {
      const minutes = Math.ceil((MIN_FULL_SIGN_IN_INTERVAL_MS - since) / 60000);
      throw new Error(`iCloud refused the session again: next sign-in attempt in ${minutes} min`, {
        cause,
      });
    }
    this.lastFullSignInAt = this.now();
    this.inflightSignIn = (async () => {
      this.logger.info('The iCloud session expired, signing in again');
      const result = await this.client.login({ force: true });
      if (result === LOGIN_STATUS.TWO_FACTOR_REQUIRED) {
        await this.setStatus(TRACKER_STATUS.TWO_FACTOR_REQUIRED);
        throw new Error('iCloud is asking for a new two-factor code', { cause });
      }
    })();
    try {
      await this.inflightSignIn;
    } finally {
      this.inflightSignIn = null;
    }
  }

  async doRefresh() {
    // Measured BEFORE calling Apple, not after: the refresh loop ticks every
    // `poll_frequency` seconds from the tick, so a call that takes a few
    // seconds used to push `lastRefreshAt` past the next tick — that tick was
    // then judged "too early" and skipped, and a 60 s interval updated the
    // values every 120 s.
    const startedAt = this.now();
    // Expired session: sign in again once, then retry (see renewSession).
    const rawDevices = await this.withSessionRenewal(() =>
      this.client.fetchDevices({ includeFamily: this.config.include_family }),
    );

    // A device another account already reports (the same iPhone seen through
    // the family of one account and the Apple ID of another) is left to that
    // account: two trackers publishing on one device would fight over its
    // presence and fire every arrival twice.
    this.devices = normalizeAppleDevices(rawDevices).filter(
      (device) => !this.fleet?.claimedElsewhere(this, device.id),
    );
    this.keepLastKnownLocations();
    this.keepLastKnownBattery();
    this.reportChargingGaps();
    // Only on success: a failed call must not hold the next tick back.
    this.lastRefreshAt = startedAt;
    this.logger.info(`Find My returned ${this.devices.length} device(s)`);

    // A device added to (or removed from) the account shows up here: re-publish
    // the catalog first, so the states below always land on an existing device.
    //
    // The battery features are part of the signature, not just the ids: they are
    // only declared for a device that reports a battery, so a phone discovered
    // while Apple could not reach it would otherwise keep a catalog entry with
    // no battery row until the account itself changed.
    const signature = this.devices
      .map((device) => `${device.id}/${device.batteryLevel !== null}/${device.charging !== null}`)
      .join('|');
    if (signature !== this.deviceSignature) {
      this.deviceSignature = signature;
      await this.publishDiscoveredDevices();
    }

    await this.publishStates();
    return this.devices;
  }

  /**
   * Carry the last known position over to a refresh that carries none.
   *
   * Apple drops `location` from the payload of a device it could not reach on
   * that cycle (asleep, no network, still being located). Publishing nothing
   * for it makes Gladys show "no recent value" on every position feature a few
   * hours later, when the device has simply not moved. Find My itself shows the
   * last known position in that case — so do we, and `Position age` keeps
   * growing since it is computed from Apple's own timestamp.
   */
  keepLastKnownLocations() {
    for (const device of this.devices) {
      if (device.location) {
        this.lastLocations.set(device.id, device.location);
      } else {
        const known = this.lastLocations.get(device.id);
        if (known) {
          device.location = known;
        }
      }
    }
  }

  /**
   * Carry the last known battery over to a refresh that carries none.
   *
   * Same story as the positions: Apple reports no battery for a device it could
   * not reach on that cycle, and the normalization reads the bogus 0% of that
   * payload as "unknown" rather than publishing it. Without this, a phone that
   * goes offline for a while stops publishing its battery altogether, Gladys
   * shows "no recent value" on a battery that has simply not been read again,
   * and the battery features come and go from the catalog on every round trip.
   *
   * Find My itself shows the last battery it knew in that case, so do we.
   */
  keepLastKnownBattery() {
    for (const device of this.devices) {
      // Field by field: an accessory reports a level and no charging state, a
      // device Apple half-answered for can report the opposite.
      const known = this.lastBatteries.get(device.id) ?? {};
      if (device.batteryLevel === null) {
        device.batteryLevel = known.batteryLevel ?? null;
      }
      if (device.charging === null) {
        device.charging = known.charging ?? null;
      }
      this.lastBatteries.set(device.id, {
        batteryLevel: device.batteryLevel,
        charging: device.charging,
      });
    }
  }

  /**
   * Say it in the logs when Apple gives no charging state for a device.
   *
   * `batteryStatus` is the only field Find My carries about the plug, and Apple
   * answers `Unknown` (or nothing at all) for a device it could not reach, for
   * an accessory, and sometimes for a Mac. The `Charging` feature then has
   * nothing to publish, so Gladys shows "no value received" on it for ever and
   * nothing anywhere says why. One line per device, only when the answer
   * changes, so the logs stay readable.
   */
  reportChargingGaps() {
    for (const device of this.devices) {
      if (device.charging === null) {
        if (!this.chargingGapsReported.has(device.id)) {
          this.chargingGapsReported.add(device.id);
          this.logger.info(
            `${device.name}: Find My reports no charging state ` +
              `(batteryStatus: ${device.batteryStatus ?? 'absent'}), ` +
              'so the Charging feature stays empty',
          );
        }
      } else if (this.chargingGapsReported.delete(device.id)) {
        this.logger.info(`${device.name}: Apple is reporting the charging state again`);
      }
    }
  }

  /**
   * The feature external_ids Gladys really holds for one of our devices, or
   * null when it tells us nothing about it (device not created by the user, or
   * a list we have not received yet).
   *
   * The SDK keeps `gladys.devices` up to date: it is refreshed on every
   * (re)connection and on each device created, updated or deleted.
   *
   * @param {string} externalId the Gladys external_id of the device
   */
  gladysFeatures(externalId) {
    const known = Array.isArray(this.gladys.devices) ? this.gladys.devices : [];
    const gladysDevice = known.find((device) => device.external_id === externalId);
    if (!gladysDevice || !Array.isArray(gladysDevice.features)) {
      return null;
    }
    return new Set(gladysDevice.features.map((feature) => feature.external_id));
  }

  /**
   * A value published on a feature Gladys does not hold is DROPPED by the host,
   * silently: remembering it as published is what then kept the dedup quiet
   * until the value moved again.
   *
   * It happens on a device created before a feature existed — the `Charging`
   * one, added back on 1.0.8: Gladys only adds a new feature to an existing
   * device when the user clicks Update on the Discovery screen, and until then
   * the row shows "no value received". So the state is not
   * remembered (the next refresh publishes it again, and the feature fills up
   * as soon as it exists) and the gap is named in the logs, once.
   *
   * @param {object} device the Apple device the state belongs to
   * @param {Set<string>|null} features what Gladys holds for it
   * @param {string} featureId the feature the state targets
   */
  featureExists(device, features, featureId) {
    if (!features || features.has(featureId)) {
      if (this.missingFeatures.delete(featureId)) {
        this.logger.info(
          `${device.name}: the feature ${featureId} exists now, publishing it again`,
        );
      }
      return true;
    }
    // Whatever we remember about it is wrong: the host never stored it. Forget
    // it, so the value goes out on the very first refresh after the user adds
    // the feature instead of waiting for the next heartbeat.
    this.gladys.forgetPublishedStates(featureId);
    if (!this.missingFeatures.has(featureId)) {
      this.missingFeatures.add(featureId);
      this.logger.warn(
        `${device.name}: Gladys has no feature ${featureId}, so its value is dropped. ` +
          'Open the Discover tab of the integration and click Update on this device.',
      );
    }
    return false;
  }

  /**
   * Publish the states of every known device.
   *
   * An unchanged value is normally skipped — the host API rate-limits states —
   * but not forever: past STATE_HEARTBEAT_MS it is published again so Gladys
   * keeps considering it recent, and a device flagged by `pollDevice` is
   * published in full straight away. The dedup itself is the SDK's
   * `publishChangedStates`: it remembers a value only once Gladys ACCEPTED it
   * (a POST refused by the 300 states per minute limit, or by a core
   * restarting, is sent again by the next call instead of being taken for
   * published — a feature that does not move, like a battery, used to stay
   * empty for half an hour that way), and splits the batch by 100.
   */
  async publishStates() {
    const states = [];
    const republished = [];
    const moves = [];

    for (const device of this.devices) {
      // The user just created this device in Gladys: it missed everything
      // published before, so send it the whole picture.
      const republishAll = this.pendingFullPublish.has(device.id);
      if (republishAll) {
        republished.push(device.id);
        this.gladys.forgetPublishedStates(deviceExternalId(this.gladys, device.id));
      }
      const wasPresent = this.presence.has(device.id) ? this.presence.get(device.id) : null;
      const result = buildStates(this.gladys, this.config, device, wasPresent);
      const features = this.gladysFeatures(deviceExternalId(this.gladys, device.id));

      if (result.ignored) {
        this.logger.debug(`${device.name}: position ignored (too vague or missing)`);
      }
      if (result.presence !== null) {
        if (result.presence !== wasPresent) {
          this.logger.info(`${device.name} is now ${result.presence ? 'at home' : 'away'}`);
          // A first reading is not a move: after a restart, every phone at
          // home would otherwise "arrive" again.
          if (wasPresent !== null) {
            moves.push(device);
          }
        }
        this.presence.set(device.id, result.presence);
      }

      for (const state of result.states) {
        // A feature Gladys does not hold: publishing is pointless (the host
        // drops it) and remembering it as published is what froze it.
        if (this.featureExists(device, features, state.device_feature_external_id)) {
          states.push(state);
        }
      }
    }

    let published;
    try {
      ({ count: published } = await this.gladys.publishChangedStates(states, {
        heartbeat: STATE_HEARTBEAT_MS,
      }));
      // The "this device missed everything" flag is only cleared once the
      // whole picture really went through.
      for (const id of republished) {
        this.pendingFullPublish.delete(id);
      }
    } finally {
      // After the states, not before: a scene started by the arrival that
      // reads the Presence feature must find the new value there. In a
      // `finally` all the same: the presence is already recorded, so a POST
      // refused by the host (its rate limit) would otherwise lose the move for
      // good — the next refresh sees no change.
      await this.publishPresenceEvents(moves);
    }
    if (published > 0) {
      this.requestWidgetRefresh();
    }
    return published;
  }

  /**
   * Fire the arrival and departure scene triggers for the devices that just
   * moved.
   *
   * Only for the devices the user created in Gladys: the trigger card lists
   * those, and a family device left out of Gladys on purpose must not start
   * the "any device" scenes either.
   *
   * @param {object[]} moves the Apple devices whose presence just changed
   */
  async publishPresenceEvents(moves) {
    if (moves.length === 0) {
      return;
    }
    // Across every account: "the last one out" is about the whole house.
    const devicesAtHome = this.fleet ? this.fleet.devicesAtHome() : this.devicesAtHome();
    for (const device of moves) {
      const externalId = deviceExternalId(this.gladys, device.id);
      if (!this.isCreated(externalId)) {
        continue;
      }
      const key = this.presence.get(device.id)
        ? SCENE_TRIGGER.ARRIVED_HOME
        : SCENE_TRIGGER.LEFT_HOME;
      await this.publishSceneEvent(
        key,
        presenceEventData(externalId, this.summaryOf(device), devicesAtHome),
      );
    }
  }

  /**
   * Send one scene event to Gladys, without ever failing the caller.
   *
   * An event that does not go through must not stop the states from being
   * published nor the refresh loop from running: it is logged, and a Gladys
   * that refuses them all (older than 5.1, or a manifest it has not reloaded)
   * is reported once, not on every move.
   *
   * @param {string} key one of SCENE_TRIGGER
   * @param {object} data the flat data of the event
   */
  async publishSceneEvent(key, data) {
    if (typeof this.gladys.publishSceneEvent !== 'function') {
      return;
    }
    try {
      await this.gladys.publishSceneEvent(key, data);
      this.logger.debug(`Scene event ${key} sent`);
    } catch (err) {
      if (err?.status === 404) {
        if (!this.sceneEventsRefused) {
          this.sceneEventsRefused = true;
          this.logger.warn(
            `Gladys does not know the scene trigger "${key}": scene triggers need Gladys 5.1 or later`,
          );
        }
        return;
      }
      this.logger.error(`Sending the scene event ${key} failed`, err);
    }
  }

  /**
   * Ask Gladys to re-read the widgets now: their status lines are not bound to
   * a feature, so they would otherwise wait for the end of their TTL. Gladys
   * drops a nudge sent too soon after the previous one, and one sent while the
   * WebSocket is down: both are harmless.
   */
  requestWidgetRefresh() {
    if (typeof this.gladys.requestWidgetRefresh !== 'function') {
      return;
    }
    for (const key of Object.values(WIDGET)) {
      try {
        this.gladys.requestWidgetRefresh(key);
      } catch (err) {
        this.logger.debug(`Widget refresh of ${key} not sent: ${err.message}`);
      }
    }
  }

  /** The discovery payload for the devices currently known. */
  buildDiscoveredDevices() {
    return buildDiscoveredDevices(this.gladys, this.config, this.devices);
  }

  /** How many of the devices created in Gladys this account sees at home. */
  devicesAtHome() {
    return this.createdDevices().filter((device) => this.presence.get(device.id) === true).length;
  }

  /**
   * Publish the discovered devices to Gladys.
   *
   * With several accounts, the catalog is the devices of ALL of them: each
   * publication replaces the list of the Discover tab, so one account must not
   * wipe out the devices of the other.
   */
  async publishDiscoveredDevices() {
    if (this.fleet) {
      return this.fleet.publishDiscoveredDevices();
    }
    if (this.devices.length === 0) {
      return;
    }
    await this.gladys.publishDiscoveredDevices(this.buildDiscoveredDevices());
  }

  /** The Apple device behind a Gladys external_id, or null. */
  findByExternalId(externalId) {
    return findAppleDeviceByExternalId(this.gladys, this.devices, externalId);
  }

  /** Make one device play the Find My sound (the `identify` action). */
  async ring(externalId) {
    const device = this.findByExternalId(externalId);
    if (!device) {
      throw new Error('This device is not in the Find My list any more');
    }
    // Same expired-session recovery as a refresh: a ring pressed right after
    // Apple dropped the session must not fail while the next tick would recover.
    await this.withSessionRenewal(() => this.client.playSound(device.id));
    return device;
  }

  /**
   * A command sent from the dashboard or a scene (`onSetValue`).
   *
   * Every measurement of a device is read-only: the one writable feature is the
   * ring button, so anything else is refused rather than silently ignored (a
   * rejected handler is acked as failed, and the user sees it).
   *
   * The button is a push button: a press is a press, so the value it carries is
   * not read — and nothing is published back, the feature holds no state.
   *
   * @param {string} deviceId the Gladys external_id of the targeted device
   * @param {string} featureId the Gladys external_id of the actioned feature
   * @returns {Promise<object>} the Apple device that was made to ring
   */
  async setFeatureValue(deviceId, featureId) {
    const device = this.findByExternalId(deviceId);
    if (!device) {
      throw new Error('This device is not in the Find My list any more');
    }
    if (featureId !== this.ringFeatureOf(device)) {
      throw new Error(`The feature ${featureId} is read-only`);
    }

    await this.withSessionRenewal(() => this.client.playSound(device.id));
    return device;
  }

  /** External_id of the ring button of an Apple device. */
  ringFeatureOf(device) {
    return featureExternalId(this.gladys, device.id, FEATURE.RING);
  }

  /** External_id of an Apple device, used by the tests and the logs. */
  externalIdOf(device) {
    return deviceExternalId(this.gladys, device.id);
  }

  /** Has the user created this device in Gladys? */
  isCreated(externalId) {
    const known = Array.isArray(this.gladys.devices) ? this.gladys.devices : [];
    return known.some((device) => device.external_id === externalId);
  }

  /** The Apple devices the user created in Gladys, in the Find My order. */
  createdDevices() {
    return this.devices.filter((device) => this.isCreated(this.externalIdOf(device)));
  }

  /** Where one Apple device stands, in plain values (see summarizeDevice). */
  summaryOf(device) {
    const present = this.presence.has(device.id) ? this.presence.get(device.id) : null;
    return summarizeDevice(this.config, device, present, this.now());
  }

  /** How long ago Find My was last read, in minutes (null: never). */
  refreshedMinutesAgo() {
    if (!this.lastRefreshAt) {
      return null;
    }
    return Math.max(0, Math.floor((this.now() - this.lastRefreshAt) / 60000));
  }

  /**
   * The external_id of one feature of a device, or null when Gladys does not
   * hold it (a widget tile bound to it would be dropped). When Gladys has not
   * told us its features, the feature is assumed to exist.
   *
   * @param {object} device the Apple device
   * @param {string} feature one of FEATURE
   */
  featureIdOf(device, feature) {
    const id = featureExternalId(this.gladys, device.id, feature);
    const features = this.gladysFeatures(this.externalIdOf(device));
    return !features || features.has(id) ? id : null;
  }

  /**
   * Read Find My now, on behalf of a user (a widget button, a scene action),
   * instead of waiting for the next tick.
   *
   * Still never more than one call every MIN_REFRESH_INTERVAL_MS: a scene
   * running in a loop, or a finger on the button, must not get the account
   * rate-limited by Apple. A read that recent is simply reused.
   */
  async refreshNow() {
    if (!this.isConnected()) {
      throw new Error(
        this.status === TRACKER_STATUS.TWO_FACTOR_REQUIRED
          ? 'iCloud is asking for a new two-factor code'
          : 'Not signed in to iCloud',
      );
    }
    const fresh =
      this.lastRefreshAt > 0 && this.now() - this.lastRefreshAt < MIN_REFRESH_INTERVAL_MS;
    return this.refresh({ force: !fresh });
  }

  /**
   * Show a message on the screen of one device (the `send_message` scene
   * action).
   *
   * @param {string} externalId the Gladys external_id of the device
   * @param {string} text the message, already checked (normalizeMessage)
   * @param {{ sound?: boolean }} [options] also play the Find My sound
   */
  async sendMessage(externalId, text, options = {}) {
    if (!this.isConnected()) {
      throw new Error('Not signed in to iCloud');
    }
    const device = this.findByExternalId(externalId);
    if (!device) {
      throw new Error('This device is not in the Find My list any more');
    }
    await this.withSessionRenewal(() => this.client.sendMessage(device.id, text, options));
    return device;
  }
}
