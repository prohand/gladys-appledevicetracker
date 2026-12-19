// -----------------------------------------------------------------------------
// Integration configuration.
//
// The user fills it in Gladys, from the `config_schema` declared in
// `gladys-assistant-integration.json`. The SDK fetches it (`gladys.getConfig()`)
// and notifies every change through `gladys.onConfigUpdated()`.
//
// This module holds the defaults and normalizes the received object, so the
// rest of the code never deals with `undefined` or with a number that arrived
// as a string from the form.
// -----------------------------------------------------------------------------

import { DEVICE_POLL_FREQUENCIES } from '@gladysassistant/integration-sdk';

// Defaults: they MUST stay consistent with the `default` values declared in the
// `config_schema` of the manifest (see test/manifest.test.js).
export const DEFAULT_CONFIG = {
  apple_id: '',
  apple_password: '',
  // The selector of the Gladys house presence is measured from (a select with
  // `source: "houses"`, so no `default` in the manifest): empty = the typed
  // coordinates below. When set, its position wins (src/homeLocation.js).
  home_house: '',
  // The coordinates are optional text fields in the manifest (no `default`
  // there): they are pre-filled from the Gladys house at startup, and these
  // values are the last resort when Gladys itself has no position.
  home_latitude: 48.8566, // Paris
  home_longitude: 2.3522,
  home_radius: 150, // meters, radius marking a device as "at home"
  poll_frequency: 300, // seconds, how often Gladys asks for a refresh
  max_accuracy: 500, // meters, positions vaguer than this are ignored
  include_family: true, // also expose Family Sharing devices
  // Internal key, NOT in config_schema: the iCloud session (tokens + cookies)
  // saved with `setConfig` so a restart does not ask for a new 2FA code.
  icloud_session: '',
  // Internal key, NOT in config_schema either: where the automatic sign-in
  // retry stands after an outage (JSON: failed attempts in a row, time of the
  // next one, last error). Saved so a restart of the container (an update, a
  // reboot) keeps waiting instead of calling Apple again at once.
  signin_retry: '',
  // An optional second iCloud account. Apple lets a person belong to ONE
  // family only: someone already in another family (shared for Apple Music,
  // for instance) cannot be added to the main account's family, so their
  // devices are read through their own Apple ID instead. Left empty, nothing
  // changes. Its family devices are off by default: the account is usually
  // added for its own devices, and its family is often someone else's.
  apple_id_2: '',
  apple_password_2: '',
  include_family_2: false,
  icloud_session_2: '',
  signin_retry_2: '',
};

/** The iCloud accounts the integration can read, in priority order. */
export const ACCOUNT = {
  MAIN: 'main',
  SECOND: 'second',
};

export const ACCOUNTS = [ACCOUNT.MAIN, ACCOUNT.SECOND];

// Where each account keeps its values in the config.
const ACCOUNT_KEYS = {
  [ACCOUNT.MAIN]: {
    apple_id: 'apple_id',
    apple_password: 'apple_password',
    include_family: 'include_family',
    icloud_session: 'icloud_session',
    signin_retry: 'signin_retry',
  },
  [ACCOUNT.SECOND]: {
    apple_id: 'apple_id_2',
    apple_password: 'apple_password_2',
    include_family: 'include_family_2',
    icloud_session: 'icloud_session_2',
    signin_retry: 'signin_retry_2',
  },
};

/** The config key holding the saved iCloud session of an account. */
export function sessionKeyOf(account) {
  return ACCOUNT_KEYS[account].icloud_session;
}

/** The config key holding the sign-in retry state of an account. */
export function retryKeyOf(account) {
  return ACCOUNT_KEYS[account].signin_retry;
}

/**
 * The config ONE account sees: the shared settings (home, radius, interval),
 * with the credentials, the family flag and the session of that account under
 * the usual keys. The tracker reads it as if it were the only account.
 *
 * @param {object} config a normalized config
 * @param {string} account one of ACCOUNT
 */
export function accountConfig(config, account) {
  const keys = ACCOUNT_KEYS[account];
  return {
    ...config,
    apple_id: config[keys.apple_id],
    apple_password: config[keys.apple_password],
    include_family: config[keys.include_family],
    icloud_session: config[keys.icloud_session],
    signin_retry: config[keys.signin_retry],
  };
}

/**
 * Has the user started filling in the second account? The main one is always
 * expected; the second one only once something was typed in its fields.
 */
export function hasSecondAccount(config) {
  return config.apple_id_2.length > 0 || config.apple_password_2.length > 0;
}

/**
 * The same Apple ID typed twice: two sessions of one account would fight over
 * the same devices for nothing. Compared without case, as Apple does.
 */
export function sameAppleIdTwice(config) {
  return (
    config.apple_id_2.length > 0 &&
    config.apple_id_2.toLowerCase() === config.apple_id.toLowerCase()
  );
}

// Bounds mirrored from the manifest, applied here too: the form validates the
// user input, but a config restored from an older version must not be able to
// hammer Apple every second.
const BOUNDS = {
  home_latitude: [-90, 90],
  home_longitude: [-180, 180],
  home_radius: [20, 10000],
  poll_frequency: [60, 3600],
  max_accuracy: [10, 20000],
};

// The coordinates are text fields in the manifest (a `number` input rounds
// 48.8566 to 49, and the manifest has no `step`), so the value arrives as a
// string typed by hand: trim it, and accept the comma used as a decimal
// separator in French.
function toNumber(raw, key) {
  let input = raw ?? DEFAULT_CONFIG[key];
  if (typeof input === 'string') {
    input = input.trim().replace(',', '.');
    if (input === '') {
      return DEFAULT_CONFIG[key];
    }
  }
  const value = Number(input);
  if (!Number.isFinite(value)) {
    return DEFAULT_CONFIG[key];
  }
  const [min, max] = BOUNDS[key];
  return Math.min(max, Math.max(min, value));
}

// Gladys stores `poll_frequency` on a device as an ENUM of MILLISECONDS
// (DEVICE_POLL_FREQUENCIES, exported by the SDK): 1000, 2000, 10000, 15000,
// 30000 and 60000. Any other value is rejected when publishing the devices,
// with `devices[0].poll_frequency: invalid poll frequency`.
//
// The user setting is in seconds and goes up to an hour, so it cannot be sent
// as-is: we ask Gladys for the SLOWEST tick it accepts (one minute) and the
// tracker throttles the real Find My calls to the configured interval. Gladys
// calling onPoll more often than needed is free — the tracker just answers with
// its cache.
export const GLADYS_POLL_FREQUENCIES_MS = Object.values(DEVICE_POLL_FREQUENCIES).sort(
  (a, b) => a - b,
);

/**
 * The largest poll frequency Gladys accepts that is not slower than the
 * configured interval, in milliseconds.
 * @param {number} seconds the user interval, in seconds
 */
export function gladysPollFrequency(seconds) {
  const wanted = Number(seconds) * 1000;
  const allowed = GLADYS_POLL_FREQUENCIES_MS.filter((value) => value <= wanted);
  return allowed.length > 0 ? Math.max(...allowed) : Math.min(...GLADYS_POLL_FREQUENCIES_MS);
}

/**
 * Merge the user config with the defaults and force the types.
 * @param {Record<string, unknown>} raw config returned by the SDK
 */
export function normalizeConfig(raw = {}) {
  return {
    ...DEFAULT_CONFIG,
    ...raw,
    apple_id: String(raw.apple_id ?? '').trim(),
    apple_password: String(raw.apple_password ?? ''),
    home_house: String(raw.home_house ?? '').trim(),
    home_latitude: toNumber(raw.home_latitude, 'home_latitude'),
    home_longitude: toNumber(raw.home_longitude, 'home_longitude'),
    home_radius: toNumber(raw.home_radius, 'home_radius'),
    poll_frequency: toNumber(raw.poll_frequency, 'poll_frequency'),
    max_accuracy: toNumber(raw.max_accuracy, 'max_accuracy'),
    // A checkbox arrives as a boolean; anything but an explicit false is true.
    include_family: raw.include_family !== false,
    icloud_session: String(raw.icloud_session ?? ''),
    signin_retry: String(raw.signin_retry ?? ''),
    apple_id_2: String(raw.apple_id_2 ?? '').trim(),
    apple_password_2: String(raw.apple_password_2 ?? ''),
    // Off unless explicitly ticked (see DEFAULT_CONFIG).
    include_family_2: raw.include_family_2 === true,
    icloud_session_2: String(raw.icloud_session_2 ?? ''),
    signin_retry_2: String(raw.signin_retry_2 ?? ''),
  };
}

/**
 * True when the raw config already carries a usable home position, i.e. the
 * user typed it or we pre-filled it from the Gladys house. Reads the RAW
 * config on purpose: `normalizeConfig` replaces a missing coordinate by the
 * default, so a normalized config can never look empty.
 * @param {Record<string, unknown>} raw config returned by the SDK
 */
export function hasHomeCoordinates(raw = {}) {
  return ['home_latitude', 'home_longitude'].every((key) => {
    const value = raw[key];
    if (typeof value === 'string') {
      return value.trim() !== '' && Number.isFinite(Number(value.trim().replace(',', '.')));
    }
    return Number.isFinite(value);
  });
}

/**
 * True when the user has filled in the credentials the integration needs to
 * even try to sign in.
 */
export function hasCredentials(config) {
  return config.apple_id.length > 0 && config.apple_password.length > 0;
}

/**
 * True when the two configs describe the SAME iCloud account: used on a config
 * update to decide between "just re-publish the devices" and "sign in again".
 * Compares the main account; pass the configs of one account (accountConfig)
 * to compare that one.
 */
export function sameAccount(a, b) {
  return a.apple_id === b.apple_id && a.apple_password === b.apple_password;
}

// Keys the user actually sets in the Configuration screen, credentials apart
// (see sameAccount). The sessions are deliberately NOT among them: the
// integration writes them itself, and that write comes back as a config update
// — reacting to it would call Apple for nothing.
const SETTINGS_KEYS = [
  'home_house',
  'home_latitude',
  'home_longitude',
  'home_radius',
  'poll_frequency',
  'max_accuracy',
  'include_family',
  'include_family_2',
];

/** True when no user-facing setting changed between the two configs. */
export function sameSettings(a, b) {
  return SETTINGS_KEYS.every((key) => a[key] === b[key]);
}
