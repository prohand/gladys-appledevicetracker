// -----------------------------------------------------------------------------
// iCloud "Find My" client.
//
// This is the only file that talks to Apple. It covers the three steps a
// browser goes through on icloud.com:
//
//   1. SRP sign-in on idmsa.apple.com  (src/icloud/srp.js does the maths)
//   2. two-factor validation, then a TRUST token so later restarts do not ask
//      for a new code
//   3. accountLogin on setup.icloud.com, which hands out the per-account
//      service URLs — the one we need is `findme`
//
// Then `fetchDevices()` calls the same `refreshClient` endpoint the Find My web
// app calls (sending back the `serverContext` of the previous answer, as the
// web app does), and returns the raw device list.
//
// Apple documents none of this: it is a private API and it can change without
// notice. Everything here is therefore defensive — no field is assumed present,
// and an expired session is detected and replayed rather than crashing the
// integration.
// -----------------------------------------------------------------------------

import { randomUUID } from 'node:crypto';
import { createLogger } from '@gladysassistant/integration-sdk';
import { createSrpClient, derivePasswordKey } from './srp.js';

const logger = createLogger({ name: 'icloud' });

const AUTH_ENDPOINT = 'https://idmsa.apple.com/appleauth/auth';
const SETUP_ENDPOINT = 'https://setup.icloud.com/setup/ws/1';
const HOME_ENDPOINT = 'https://www.icloud.com';

// Public key of the iCloud web sign-in widget: not a secret, it is served to
// every browser that opens icloud.com.
const WIDGET_KEY = 'd39ba9916b7251055b22c7f910e2ea796ee65e98b2ddecea8f5dde8d9d1a815d';
const CLIENT_BUILD_NUMBER = '2523Project37';
const CLIENT_MASTERING_NUMBER = '2523B41';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 ' +
  '(KHTML, like Gecko) Version/17.0 Safari/605.1.15';

const REQUEST_TIMEOUT_MS = 20_000;

// Apple locates the devices ASYNCHRONOUSLY: `refreshClient` answers right away
// with the device list, but the positions of the devices it is still waking up
// are missing from that first answer. The Find My web app simply keeps asking
// every few seconds — so do we, otherwise the first refresh after a sign-in
// publishes a battery level and nothing else.
const LOCATE_RETRIES = 2;
const LOCATE_RETRY_DELAY_MS = 5_000;

// The devices shared through Family Sharing load the same way, member by
// member: Apple lists each member in `userInfo.membersInfo` with a
// `deviceFetchStatus` of "LOADING" until it has their devices, and leaves them
// out of `content` meanwhile. Some members never leave "LOADING" (a Mac with
// location sharing off), so asking again stops as soon as nothing progresses.
const FAMILY_RETRIES = 5;
const FAMILY_RETRY_DELAY_MS = 2_000;

/** Sign-in outcomes returned by `login()`. */
export const LOGIN_STATUS = {
  CONNECTED: 'connected',
  TWO_FACTOR_REQUIRED: '2fa_required',
};

/**
 * Where Apple can send the six-digit code. An account with at least one trusted
 * Apple device gets a push; an account whose only second factor is a phone
 * number needs an explicit SMS request (and validates on another endpoint).
 */
export const TWO_FACTOR_MODE = {
  DEVICE: 'device',
  SMS: 'sms',
};

/** Thrown when the saved session is no longer accepted: a full sign-in is due. */
export class SessionExpiredError extends Error {}

/** Thrown when Apple refuses the credentials or the security code. */
export class AuthenticationError extends Error {}

/**
 * Thrown when Apple sent no two-factor code (push and SMS both refused).
 *
 * Not a verdict on the account: the sign-in attempt the code belongs to can be
 * the problem (see `resendSecurityCode`). The "too many codes" lock is NOT one
 * of these: asking again there only extends the lock.
 */
export class CodeNotSentError extends AuthenticationError {}

/**
 * Apple refused the start of the sign-in with `-900007` (HTTP 400).
 *
 * The sign-in page of Apple runs a bot check (`/appleauth/shld/v2/verify.js`:
 * canvas and WebGL fingerprints, headless and automation detection) that sets
 * the `appleauth_shld_bt_ck` cookie. Apple does not ask for it every time: in
 * December 2026 the same `signin/init` got its 200 without the cookie, then
 * `-900007` right after a few attempts from the same address, and on every
 * attempt from an address that had been refused for days. A risk check, then,
 * that seems to calm down when the attempts stop.
 *
 * The integration does not try to pass that check: faking a browser to get
 * through a security control of Apple is not something it does. An
 * AuthenticationError, so it is never retried on its own: attempts are what
 * raise the risk.
 */
export class BrowserCheckRequiredError extends AuthenticationError {}

/** The service error code Apple puts in a refusal, as `-900007`. */
const BROWSER_CHECK_ERROR_CODE = '-900007';

/**
 * Thrown when Apple's sign-in servers answer with a server error (5xx).
 *
 * That is an outage, not a verdict on the account: the caller should try again
 * later with the same session, never fall back to a full password sign-in
 * (which only adds sign-in attempts against an account Apple may then lock).
 */
export class ICloudUnavailableError extends Error {}

/** A 5xx answer: Apple is down or overloaded, the request itself was fine. */
function isServerError(status) {
  return status >= 500 && status <= 599;
}

function serviceErrorCode(body) {
  const serviceError = Array.isArray(body?.serviceErrors) ? body.serviceErrors[0] : null;
  return serviceError?.code === undefined ? null : String(serviceError.code);
}

function readErrorMessage(body, status) {
  if (body && typeof body === 'object') {
    const serviceError = Array.isArray(body.serviceErrors) ? body.serviceErrors[0] : null;
    const message =
      serviceError?.message ||
      body.error?.message ||
      (typeof body.error === 'string' ? body.error : null) ||
      body.reason;
    if (message) {
      return message;
    }
  }
  // Apple often gives a bare code and no message: "HTTP 400" alone told
  // nobody which refusal it was.
  const code = serviceErrorCode(body);
  return code ? `HTTP ${status}, code ${code}` : `HTTP ${status}`;
}

/**
 * Apple's "this account needs a repair" mark: pending steps on the Apple ID
 * (new terms to accept, most often), answered as HTTP 412 with this header.
 */
function asksForRepair(response) {
  return response.status === 412 && Boolean(response.headers.get('x-apple-repair-session-token'));
}

/** What the user can do about a repair mark, appended to Apple's refusal. */
function repairHint(response) {
  return asksForRepair(response)
    ? ': Apple says this Apple ID needs attention (new terms to accept, most often), ' +
        'sign in once on icloud.com with it'
    : '';
}

/**
 * True when a refusal on a `securitycode` endpoint is in fact an ACCEPTED code.
 *
 * Since mid-2026 Apple answers 409 to a right code (with `X-Apple-Edp: true`)
 * and only says the truth in the body, `securityCode.valid`, and by handing out
 * a new session token. Read as a refusal, the user typed fresh codes in a loop
 * and each one came back "rejected: HTTP 409".
 *
 * An Apple ID with pending repair steps gets a 412 carrying a repair session
 * token for a right code instead; the trust and `accountLogin` steps then
 * succeed (same finding as timlaing/pyicloud #465).
 */
function codeAcceptedDespiteRefusal(response) {
  if (asksForRepair(response)) {
    return response.body?.securityCode?.valid !== false;
  }
  if (response.status !== 409) {
    return false;
  }
  const valid = response.body?.securityCode?.valid;
  if (valid !== undefined) {
    return valid === true;
  }
  return Boolean(response.headers.get('x-apple-session-token'));
}

// Where Apple can put the entries of a Find My answer. `content` is the device
// list every account gets; the others only ever show up on accounts (and Apple
// builds) that serve the "Items" of Find My through the web API. They are read
// defensively so the day Apple starts returning them, AirTags and third-party
// Find My accessories are discovered without another release.
const DEVICE_LIST_KEYS = ['content', 'items', 'accessories', 'fmlyContent', 'fmlyItems'];

/** Every device-looking entry of a `refreshClient` answer, whatever the key. */
function collectEntries(body) {
  const entries = [];
  for (const key of DEVICE_LIST_KEYS) {
    if (Array.isArray(body?.[key])) {
      entries.push(...body[key]);
    }
  }
  return entries;
}

/**
 * The context Apple hands back with every Find My answer, to be sent with the
 * next call. Without it each call starts from scratch on Apple's side, and the
 * family members it was still loading on the previous call are "LOADING" again.
 */
function readServerContext(body) {
  const context = body?.serverContext;
  if (!context || typeof context !== 'object') {
    return null;
  }
  // Same as the maintained pyicloud: the theft-and-loss block is not sent back.
  return { ...context, theftLoss: null };
}

/** The Family Sharing members Apple lists, and those still loading. */
function readFamily(body) {
  const info = body?.userInfo;
  if (!info || typeof info !== 'object') {
    return { members: null, loading: [] };
  }
  const members = info.membersInfo && typeof info.membersInfo === 'object' ? info.membersInfo : {};
  const ids = info.hasMembers === false ? [] : Object.keys(members);
  return {
    members: ids.length,
    loading: ids.filter((id) => members[id]?.deviceFetchStatus === 'LOADING').sort(),
  };
}

/** Did Apple manage to locate this device on this call? */
function hasLocation(raw) {
  const location = raw && raw.location;
  return Boolean(location) && Number.isFinite(Number(location.latitude));
}

export class ICloudClient {
  /**
   * @param {object} options
   * @param {string} options.appleId account email
   * @param {string} options.password account password
   * @param {object} [options.session] session restored from the Gladys config
   * @param {(session: object) => Promise<void>} [options.onSessionChange] called
   *   whenever the session changes, so the caller can persist it
   * @param {typeof fetch} [options.fetchImpl] injected in tests
   * @param {(ms: number) => Promise<void>} [options.sleepImpl] injected in tests
   */
  constructor({
    appleId,
    password,
    session = {},
    onSessionChange,
    fetchImpl = fetch,
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  }) {
    this.appleId = appleId;
    this.password = password;
    this.onSessionChange = onSessionChange;
    this.fetchImpl = fetchImpl;
    this.sleepImpl = sleepImpl;

    // Restored session (may be empty on a first run).
    this.clientId = session.clientId || `auth-${randomUUID().toLowerCase()}`;
    this.sessionToken = session.sessionToken || null;
    this.trustToken = session.trustToken || null;
    this.accountCountryCode = session.accountCountryCode || null;
    this.sessionId = session.sessionId || null;
    this.scnt = session.scnt || null;
    this.cookies = new Map(Object.entries(session.cookies || {}));
    this.webservices = session.webservices || {};
    // In memory only: it belongs to the Find My session, not the iCloud one.
    this.findMyServerContext = null;
    this.family = { members: null, loading: [] };
    this.familySummary = null;

    this.awaiting2FA = false;
    // How (and where) Apple sends the code for THIS sign-in. Persisted: the
    // container can restart between the code request and the code entry.
    this.twoFactorMode = session.twoFactorMode || TWO_FACTOR_MODE.DEVICE;
    this.twoFactorPhoneId = session.twoFactorPhoneId ?? null;
    this.twoFactorTarget = session.twoFactorTarget || null;
    // Why Apple did not send anything, when it did not: shown in the
    // Configuration screen instead of a "a code was sent" that never arrived.
    this.twoFactorError = null;
  }

  /** The part of the state worth persisting between two container restarts. */
  toSession() {
    return {
      clientId: this.clientId,
      sessionToken: this.sessionToken,
      trustToken: this.trustToken,
      accountCountryCode: this.accountCountryCode,
      sessionId: this.sessionId,
      scnt: this.scnt,
      cookies: Object.fromEntries(this.cookies),
      webservices: this.webservices,
      twoFactorMode: this.twoFactorMode,
      twoFactorPhoneId: this.twoFactorPhoneId,
      twoFactorTarget: this.twoFactorTarget,
    };
  }

  async saveSession() {
    if (this.onSessionChange) {
      await this.onSessionChange(this.toSession());
    }
  }

  // --- HTTP plumbing ---------------------------------------------------------

  cookieHeader() {
    if (this.cookies.size === 0) {
      return null;
    }
    return [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; ');
  }

  storeCookies(response) {
    const setCookies =
      typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const [pair] = raw.split(';');
      const index = pair.indexOf('=');
      if (index <= 0) {
        continue;
      }
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      // An expired cookie is Apple's way of clearing it.
      if (value === '' || /expires=Thu, 01 Jan 1970/i.test(raw)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
  }

  async request(url, { method = 'GET', headers = {}, body } = {}) {
    const cookie = this.cookieHeader();
    const response = await this.fetchImpl(url, {
      method,
      headers: {
        'User-Agent': USER_AGENT,
        Accept: 'application/json, text/plain, */*',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'follow',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    this.storeCookies(response);

    const text = await response.text();
    let parsed = null;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }

    return { status: response.status, headers: response.headers, body: parsed, text };
  }

  authHeaders() {
    return {
      Accept: 'application/json, text/javascript, */*; q=0.01',
      Origin: HOME_ENDPOINT,
      Referer: `${HOME_ENDPOINT}/`,
      'X-Apple-Widget-Key': WIDGET_KEY,
      'X-Apple-OAuth-Client-Id': WIDGET_KEY,
      'X-Apple-OAuth-Client-Type': 'firstPartyAuth',
      'X-Apple-OAuth-Redirect-URI': HOME_ENDPOINT,
      'X-Apple-OAuth-Require-Grant-Code': 'true',
      'X-Apple-OAuth-Response-Mode': 'web_message',
      'X-Apple-OAuth-Response-Type': 'code',
      'X-Apple-OAuth-State': this.clientId,
      // The id of the sign-in frame of icloud.com, the same value as the state
      // above. Since December 2026 Apple answers `503 Service Temporarily
      // Unavailable` to a `signin/init` without it, from any network and for
      // days: it read as an outage, or as a blocked IP, while Apple was simply
      // refusing the request. With it, the same request gets its 200.
      'X-Apple-Frame-Id': this.clientId,
      ...(this.sessionId ? { 'X-Apple-ID-Session-Id': this.sessionId } : {}),
      ...(this.scnt ? { scnt: this.scnt } : {}),
    };
  }

  // Apple carries the session state in RESPONSE HEADERS, not in the body: every
  // answer of the sign-in flow can refresh one of them, so keep what we get and
  // never overwrite a known value with an empty one.
  rememberAuthHeaders(headers) {
    const fields = {
      sessionToken: 'x-apple-session-token',
      sessionId: 'x-apple-id-session-id',
      scnt: 'scnt',
      accountCountryCode: 'x-apple-id-account-country',
      trustToken: 'x-apple-twosv-trust-token',
    };
    for (const [property, header] of Object.entries(fields)) {
      const value = headers.get(header);
      if (value) {
        this[property] = value;
      }
    }
  }

  // --- Sign-in ---------------------------------------------------------------

  /**
   * Sign in, reusing the saved session when Apple still accepts it.
   *
   * @param {{ force?: boolean }} [options] `force` skips the saved session and
   *   runs the password sign-in straight away. The caller uses it when it KNOWS
   *   the session is dead — Find My answered 401/421/450 — because Apple keeps
   *   accepting that session on `accountLogin` for a while after Find My stopped
   *   serving it. Reusing it there was an endless loop: sign in "successfully",
   *   ask Find My again, get the same rejection. `preferSms` asks for the
   *   two-factor code by SMS when the sign-in needs one.
   * @returns {Promise<string>} one of LOGIN_STATUS
   */
  async login({ force = false, preferSms = false } = {}) {
    if (force) {
      await this.dropSessionKeepingTrust();
    }

    if (this.sessionToken) {
      try {
        await this.accountLogin();
        logger.info('Signed in to iCloud with the saved session');
        this.awaiting2FA = false;
        return LOGIN_STATUS.CONNECTED;
      } catch (err) {
        if (!(err instanceof SessionExpiredError)) {
          throw err;
        }
        logger.info('The saved iCloud session expired, signing in again');
        // The tokens Apple just refused would be sent again by the SRP round
        // below, and a stale cookie is enough for Apple to answer the old,
        // rejected session once more.
        await this.dropSessionKeepingTrust();
      }
    }

    const needs2FA = await this.authenticateWithSrp();
    if (needs2FA) {
      this.awaiting2FA = true;
      // Ask Apple to actually SEND the code. Skipping this step is how you wait
      // for a code that never arrives: the 409 alone does not guarantee the
      // push, and an account whose only second factor is a phone number gets
      // nothing at all until an SMS is explicitly requested.
      try {
        await this.requestSecurityCode({ preferSms });
      } catch (err) {
        this.twoFactorError = err.message;
        logger.warn(`Could not ask Apple to send the two-factor code: ${err.message}`);
      }
      await this.saveSession();
      return LOGIN_STATUS.TWO_FACTOR_REQUIRED;
    }

    await this.accountLogin();
    this.awaiting2FA = false;
    return LOGIN_STATUS.CONNECTED;
  }

  /**
   * Run the SRP exchange against idmsa.apple.com.
   * @returns {Promise<boolean>} true when Apple asks for a two-factor code
   */
  async authenticateWithSrp() {
    const srp = createSrpClient({ accountName: this.appleId });

    const init = await this.request(`${AUTH_ENDPOINT}/signin/init`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: {
        a: srp.publicKey.toString('base64'),
        accountName: this.appleId,
        protocols: ['s2k', 's2k_fo'],
      },
    });
    this.rememberAuthHeaders(init.headers);

    if (isServerError(init.status)) {
      throw new ICloudUnavailableError(
        `iCloud sign-in is unavailable: ${readErrorMessage(init.body, init.status)}`,
      );
    }
    if (init.status === 400 && serviceErrorCode(init.body) === BROWSER_CHECK_ERROR_CODE) {
      throw new BrowserCheckRequiredError(
        `Apple asks this sign-in for the bot check of its web page (code ${BROWSER_CHECK_ERROR_CODE}), ` +
          'usually after many attempts from the same network',
      );
    }
    if (init.status !== 200 || !init.body) {
      throw new AuthenticationError(
        `iCloud refused the sign-in request: ${readErrorMessage(init.body, init.status)}`,
      );
    }

    const { salt, b, c, iteration, protocol } = init.body;
    if (!salt || !b || !c || !iteration) {
      throw new AuthenticationError('iCloud returned an unexpected sign-in challenge');
    }

    const saltBytes = Buffer.from(salt, 'base64');
    const passwordKey = derivePasswordKey(this.password, saltBytes, iteration, protocol);
    const { proof, expectedServerProof } = srp.computeSession({
      serverPublicKey: Buffer.from(b, 'base64'),
      salt: saltBytes,
      passwordKey,
    });

    const complete = await this.request(
      `${AUTH_ENDPOINT}/signin/complete?isRememberMeEnabled=true`,
      {
        method: 'POST',
        headers: this.authHeaders(),
        body: {
          accountName: this.appleId,
          c,
          m1: proof.toString('base64'),
          m2: expectedServerProof.toString('base64'),
          rememberMe: true,
          trustTokens: this.trustToken ? [this.trustToken] : [],
        },
      },
    );
    this.rememberAuthHeaders(complete.headers);

    // 409: credentials accepted, Apple now wants the two-factor code.
    if (complete.status === 409) {
      logger.info('iCloud accepted the password and is asking for a two-factor code');
      return true;
    }
    if (isServerError(complete.status)) {
      throw new ICloudUnavailableError(
        `iCloud sign-in is unavailable: ${readErrorMessage(complete.body, complete.status)}`,
      );
    }
    if (complete.status === 401 || complete.status === 403) {
      throw new AuthenticationError(
        `iCloud rejected the Apple ID or the password: ${readErrorMessage(
          complete.body,
          complete.status,
        )}`,
      );
    }
    if (complete.status < 200 || complete.status >= 300) {
      throw new AuthenticationError(
        `iCloud sign-in failed: ${readErrorMessage(complete.body, complete.status)}`,
      );
    }

    return false;
  }

  /**
   * Read the two-factor state Apple keeps for this sign-in attempt: how many
   * trusted devices the account has, and which phone numbers can receive an
   * SMS. Best effort — an unreadable answer just means "assume trusted devices".
   *
   * @returns {Promise<object|null>} the auth info, or null when Apple did not
   * serve one
   */
  async fetchAuthInfo() {
    const response = await this.request(AUTH_ENDPOINT, { headers: this.authHeaders() });
    this.rememberAuthHeaders(response.headers);
    if (response.status < 200 || response.status >= 300 || !response.body) {
      // Info, not debug: an unreadable state is the first sign that Apple
      // dropped this sign-in attempt (the push and SMS that follow fail too).
      logger.info(`No two-factor details from Apple (HTTP ${response.status})`);
      return null;
    }
    return response.body;
  }

  /**
   * Push a new code on the trusted Apple devices.
   *
   * GET, not PUT: `idmsa.apple.com` answers `405 Method Not Allowed` with
   * `Allow: GET, POST, OPTIONS` on a PUT of `/verify/trusteddevice`. A PUT
   * there is exactly how you end up waiting for a code Apple never sent.
   *
   * That GET serves the push of the sign-in, but a second one (the "new code"
   * action) is answered 409. The icloud.com page of 2026 asks with a PUT on
   * `/verify/trusteddevice/securitycode` (202) instead: tried when the GET is
   * refused, so each account gets whichever route Apple serves it.
   *
   * @returns {Promise<boolean>}
   */
  async pushCodeToTrustedDevices() {
    let response = await this.request(`${AUTH_ENDPOINT}/verify/trusteddevice`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    this.rememberAuthHeaders(response.headers);

    if (response.status < 200 || response.status >= 300) {
      logger.info(`The trusted-device push was refused (HTTP ${response.status}), trying again`);
      response = await this.request(`${AUTH_ENDPOINT}/verify/trusteddevice/securitycode`, {
        method: 'PUT',
        headers: this.authHeaders(),
      });
      this.rememberAuthHeaders(response.headers);
    }

    if (response.status < 200 || response.status >= 300) {
      this.twoFactorError =
        `Apple did not push the code to the trusted devices ` +
        `(${readErrorMessage(response.body, response.status)})${repairHint(response)}`;
      logger.warn(`${this.twoFactorError} [HTTP ${response.status}]`);
      return false;
    }

    this.twoFactorMode = TWO_FACTOR_MODE.DEVICE;
    this.twoFactorPhoneId = null;
    this.twoFactorTarget = {
      en: 'your trusted Apple devices',
      fr: 'vos appareils Apple de confiance',
      // German and Spanish carry their preposition: "an …" / "a …" vs "per SMS an …".
      de: 'an deine vertrauenswürdigen Apple-Geräte',
      es: 'a sus dispositivos Apple de confianza',
    };
    logger.info('Apple pushed a two-factor code to the trusted devices');
    return true;
  }

  /**
   * Send a code by SMS to one trusted phone number.
   *
   * POST, not PUT, for the same reason as the trusted-device push above.
   *
   * @returns {Promise<boolean>}
   */
  async sendCodeBySms(phone) {
    const response = await this.request(`${AUTH_ENDPOINT}/verify/phone`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: { phoneNumber: { id: phone.id }, mode: 'sms' },
    });
    this.rememberAuthHeaders(response.headers);

    if (response.status < 200 || response.status >= 300) {
      this.twoFactorError =
        `Apple refused to send the code by SMS ` +
        `(${readErrorMessage(response.body, response.status)})${repairHint(response)}`;
      logger.warn(`${this.twoFactorError} [HTTP ${response.status}]`);
      return false;
    }

    const number = phone.numberWithDialCode || phone.obfuscatedNumber || `#${phone.id}`;
    this.twoFactorMode = TWO_FACTOR_MODE.SMS;
    this.twoFactorPhoneId = phone.id;
    this.twoFactorTarget = {
      en: `an SMS to ${number}`,
      fr: `un SMS au ${number}`,
      de: `per SMS an ${number}`,
      es: `por SMS al ${number}`,
    };
    logger.info(`Apple sent a two-factor code by SMS to ${number}`);
    return true;
  }

  /**
   * Ask Apple to SEND the six-digit code, and remember how: the endpoint that
   * validates the code is not the same for a push and for an SMS.
   *
   * Called right after the 409 of the sign-in, and again by the "resend the
   * code" action.
   *
   * @returns {Promise<{en: string, fr: string, de: string, es: string}>} where the code was sent
   */
  async requestSecurityCode({ preferSms = false } = {}) {
    this.twoFactorError = null;

    const info = await this.fetchAuthInfo();
    // The numbers sit at the top level, or under `phoneNumberVerification` on
    // newer accounts; the same number can be in both lists.
    const phones = [];
    for (const source of [info, info?.phoneNumberVerification]) {
      for (const phone of [
        source?.trustedPhoneNumber,
        ...(Array.isArray(source?.trustedPhoneNumbers) ? source.trustedPhoneNumbers : []),
      ]) {
        if (phone && phone.id !== undefined && !phones.some((known) => known.id === phone.id)) {
          phones.push(phone);
        }
      }
    }

    // Apple describes the trusted devices in two different ways depending on
    // the account (`trustedDeviceCount` on the older two-step accounts,
    // `hasTrustedDevices` on the two-factor ones) — and sometimes in no way at
    // all. So we only give up on the push when Apple EXPLICITLY says there is
    // no device: assuming "no device" from a missing field is how an account
    // that has an iPhone ends up never being pushed anything.
    const noTrustedDevice =
      info?.hasTrustedDevices === false ||
      (info?.trustedDeviceCount !== undefined && Number(info.trustedDeviceCount) === 0);

    logger.info(
      `Apple two-factor state: ${
        noTrustedDevice ? 'no trusted device' : 'trusted device(s) available'
      }, ${phones.length} trusted phone number(s)`,
    );

    const securityCode = info?.securityCode ?? info?.phoneNumberVerification?.securityCode;
    if (securityCode?.securityCodeLocked || securityCode?.tooManyCodesSent) {
      throw new AuthenticationError(
        'Apple is blocking new codes for this account (too many attempts): ' +
          'wait a few hours, or sign in once on icloud.com to unlock it',
      );
    }

    // Trusted devices first — that is where the user expects the code — unless
    // an SMS was explicitly asked for, or Apple says there is no device.
    const attempts =
      preferSms || noTrustedDevice
        ? [() => this.sendCodeToFirstPhone(phones), () => this.pushCodeToTrustedDevices()]
        : [() => this.pushCodeToTrustedDevices(), () => this.sendCodeToFirstPhone(phones)];

    for (const attempt of attempts) {
      if (await attempt()) {
        this.twoFactorError = null;
        return this.twoFactorTarget;
      }
    }

    throw new CodeNotSentError(
      this.twoFactorError
        ? `${this.twoFactorError}. Check that your Apple ID has a trusted device or a ` +
            'trusted phone number'
        : 'Apple did not send a two-factor code: check that your Apple ID has a ' +
            'trusted device or a trusted phone number',
    );
  }

  /**
   * The "send me a new code" actions: ask Apple again, and when it refuses,
   * start a new sign-in attempt — which sends a code on its own.
   *
   * Apple can drop the two-factor state of a sign-in attempt while the code
   * of that attempt is still pending: the state read comes back empty, and
   * every route to send a new code answers 412 (community thread, post #32:
   * the push of the sign-in worked, the "new code" 52 s later did not). Only
   * a new attempt gets a code then. One per click: the user asked for it, so
   * it is not the automatic replay the tracker rate-limits.
   *
   * @param {{ preferSms?: boolean }} [options]
   * @returns {Promise<{en: string, fr: string, de: string, es: string}|null>}
   *   where the code was sent, or null when the new sign-in needed no code
   *   (Apple honoured the trust token)
   */
  async resendSecurityCode({ preferSms = false } = {}) {
    try {
      return await this.requestSecurityCode({ preferSms });
    } catch (err) {
      if (!(err instanceof CodeNotSentError)) {
        throw err;
      }
      logger.info('Apple sent no new code for this sign-in attempt, signing in again to get one');
    }

    const status = await this.login({ force: true, preferSms });
    if (status === LOGIN_STATUS.CONNECTED) {
      return null;
    }
    if (this.twoFactorError) {
      throw new CodeNotSentError(
        `${this.twoFactorError}. Check that your Apple ID has a trusted device or a ` +
          'trusted phone number',
      );
    }
    return this.twoFactorTarget;
  }

  /** Try every trusted phone number in turn. @returns {Promise<boolean>} */
  async sendCodeToFirstPhone(phones) {
    for (const phone of phones) {
      if (await this.sendCodeBySms(phone)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Send the 6-digit code the user received, then ask Apple to TRUST this
   * session so the next restarts sign in silently.
   */
  async submitSecurityCode(code) {
    const cleanCode = String(code).replace(/\D/g, '');
    if (cleanCode.length !== 6) {
      throw new AuthenticationError('The two-factor code must be 6 digits');
    }

    // A code received by SMS is validated on the phone endpoint: sending it to
    // the trusted-device one gets it rejected even when it is the right code.
    const bySms = this.twoFactorMode === TWO_FACTOR_MODE.SMS && this.twoFactorPhoneId !== null;
    const response = await this.request(
      bySms
        ? `${AUTH_ENDPOINT}/verify/phone/securitycode`
        : `${AUTH_ENDPOINT}/verify/trusteddevice/securitycode`,
      {
        method: 'POST',
        headers: this.authHeaders(),
        body: bySms
          ? {
              phoneNumber: { id: this.twoFactorPhoneId },
              securityCode: { code: cleanCode },
              mode: 'sms',
            }
          : { securityCode: { code: cleanCode } },
      },
    );
    this.rememberAuthHeaders(response.headers);

    const accepted =
      (response.status >= 200 && response.status < 300) || codeAcceptedDespiteRefusal(response);
    if (!accepted) {
      throw new AuthenticationError(
        `iCloud rejected the code: ${readErrorMessage(response.body, response.status)}`,
      );
    }

    const trust = await this.request(`${AUTH_ENDPOINT}/2sv/trust`, {
      method: 'GET',
      headers: this.authHeaders(),
    });
    this.rememberAuthHeaders(trust.headers);

    await this.accountLogin();
    this.awaiting2FA = false;
    logger.info('Two-factor validated, this session is now trusted by Apple');
  }

  /**
   * Exchange the session token for the per-account service URLs (`findme`).
   * @throws {SessionExpiredError} when Apple no longer accepts the session
   */
  async accountLogin() {
    if (!this.sessionToken) {
      throw new SessionExpiredError('No iCloud session token');
    }

    const url =
      `${SETUP_ENDPOINT}/accountLogin?clientBuildNumber=${CLIENT_BUILD_NUMBER}` +
      `&clientMasteringNumber=${CLIENT_MASTERING_NUMBER}&clientId=${this.clientId}`;

    const response = await this.request(url, {
      method: 'POST',
      headers: {
        Origin: HOME_ENDPOINT,
        Referer: `${HOME_ENDPOINT}/`,
      },
      body: {
        accountCountryCode: this.accountCountryCode,
        dsWebAuthToken: this.sessionToken,
        extended_login: true,
        trustToken: this.trustToken || '',
      },
    });

    if (response.status === 401 || response.status === 421 || response.status === 450) {
      throw new SessionExpiredError('The iCloud session is no longer valid');
    }
    // A 500 used to be read as an expired session too (pyicloud does so on the
    // Find My endpoints). Here it threw away a session Apple had not refused and
    // ran a full password sign-in in the middle of an outage — one more failed
    // attempt against the account each time. A server error is an outage: keep
    // the session, try again later.
    if (isServerError(response.status)) {
      throw new ICloudUnavailableError(
        `iCloud is unavailable: ${readErrorMessage(response.body, response.status)}`,
      );
    }
    if (response.status < 200 || response.status >= 300 || !response.body) {
      throw new AuthenticationError(
        `iCloud sign-in failed: ${readErrorMessage(response.body, response.status)}`,
      );
    }
    if (response.body.hsaChallengeRequired === true) {
      throw new SessionExpiredError('iCloud is asking for a new two-factor code');
    }

    this.webservices = response.body.webservices || {};
    // A new iCloud session: the Find My context of the old one means nothing.
    this.findMyServerContext = null;
    if (!this.findMyUrl()) {
      throw new AuthenticationError(
        'This Apple account has no Find My service: enable Find My in your iCloud settings',
      );
    }

    await this.saveSession();
  }

  findMyUrl() {
    const service = this.webservices?.findme;
    if (!service || service.status === 'inactive' || !service.url) {
      return null;
    }
    return service.url;
  }

  isAuthenticated() {
    return Boolean(this.sessionToken) && Boolean(this.findMyUrl()) && !this.awaiting2FA;
  }

  /**
   * Drop everything Apple refused, but KEEP the trust token.
   *
   * That token is what tells Apple this machine already passed the two-factor
   * check: dropping it with the rest would ask the user for a new code on every
   * expired session, which is exactly the loop this integration must avoid.
   */
  async dropSessionKeepingTrust() {
    this.sessionToken = null;
    this.sessionId = null;
    this.scnt = null;
    this.cookies.clear();
    this.webservices = {};
    this.awaiting2FA = false;
    await this.saveSession();
  }

  /** Drop the saved session: the next login() runs a full sign-in. */
  async forgetSession() {
    this.sessionToken = null;
    this.trustToken = null;
    this.sessionId = null;
    this.scnt = null;
    this.cookies.clear();
    this.webservices = {};
    this.awaiting2FA = false;
    this.twoFactorMode = TWO_FACTOR_MODE.DEVICE;
    this.twoFactorPhoneId = null;
    this.twoFactorTarget = null;
    this.twoFactorError = null;
    this.clientId = `auth-${randomUUID().toLowerCase()}`;
    await this.saveSession();
  }

  // --- Find My ---------------------------------------------------------------

  // The context the Find My web app sends with every call. `fmly` is the flag
  // that asks Apple to include (or leave out) the devices shared through Family
  // Sharing — that is what the `include_family` setting drives.
  clientContext(includeFamily = true) {
    return {
      appName: 'iCloud Find (Web)',
      appVersion: '2.0',
      timezone: process.env.TZ || 'Europe/Paris',
      inactiveTime: 0,
      apiVersion: '3.0',
      fmly: includeFamily,
      shouldLocate: true,
      selectedDevice: 'all',
      deviceListVersion: 1,
    };
  }

  findMyRequest(path, body) {
    const url =
      `${this.findMyUrl()}/fmipservice/client/web/${path}` +
      `?clientBuildNumber=${CLIENT_BUILD_NUMBER}` +
      `&clientMasteringNumber=${CLIENT_MASTERING_NUMBER}&clientId=${this.clientId}`;
    return this.request(url, {
      method: 'POST',
      headers: {
        Origin: HOME_ENDPOINT,
        Referer: `${HOME_ENDPOINT}/`,
      },
      body,
    });
  }

  /** One `refreshClient` round-trip: the device list Apple currently holds. */
  async refreshClient(includeFamily) {
    const body = { clientContext: this.clientContext(includeFamily) };
    if (this.findMyServerContext) {
      body.serverContext = this.findMyServerContext;
    }
    const response = await this.findMyRequest('refreshClient', body);

    if (response.status === 401 || response.status === 421 || response.status === 450) {
      this.findMyServerContext = null;
      throw new SessionExpiredError('The iCloud session expired while reading Find My');
    }
    if (response.status < 200 || response.status >= 300 || !response.body) {
      // A context Apple no longer accepts must not fail every next call too.
      this.findMyServerContext = null;
      throw new Error(
        `Find My refused the request: ${readErrorMessage(response.body, response.status)}`,
      );
    }

    this.findMyServerContext = readServerContext(response.body);
    this.family = readFamily(response.body);

    const entries = collectEntries(response.body);
    // Apple's answer is undocumented and changes without notice: knowing which
    // keys it carried is the only way to tell "the account has nothing" from
    // "Apple moved the list somewhere we do not read yet".
    logger.debug(
      `Find My answered with ${entries.length} entry(ies) [keys: ${Object.keys(response.body).join(
        ', ',
      )}]`,
    );
    return entries;
  }

  /**
   * Ask Find My for the current position of every device of the account.
   *
   * Apple answers the FIRST call with the devices it knows and the positions it
   * already has — often none at all, because locating them takes a few seconds
   * on their side. Asking again is the only way to get those positions (there
   * is no "wait for it" flag), so a list that carries no position at all is
   * retried a couple of times before giving up on this cycle.
   *
   * @param {{ includeFamily?: boolean }} [options]
   * @returns {Promise<object[]>} the raw device entries reported by Apple
   */
  async fetchDevices({ includeFamily = true } = {}) {
    if (!this.findMyUrl()) {
      throw new SessionExpiredError('Not signed in to Find My');
    }

    let content = await this.refreshClient(includeFamily);

    for (let attempt = 0; attempt < LOCATE_RETRIES; attempt += 1) {
      if (content.length === 0 || content.some(hasLocation)) {
        break;
      }
      logger.debug('Find My is still locating the devices, asking again');
      await this.sleepImpl(LOCATE_RETRY_DELAY_MS);
      content = await this.refreshClient(includeFamily);
    }

    if (includeFamily) {
      let loading = this.family.loading;
      for (let attempt = 0; attempt < FAMILY_RETRIES && loading.length > 0; attempt += 1) {
        logger.debug(`Find My is still loading ${loading.length} family member(s), asking again`);
        await this.sleepImpl(FAMILY_RETRY_DELAY_MS);
        content = await this.refreshClient(includeFamily);
        const still = this.family.loading;
        if (still.join() === loading.join()) {
          break;
        }
        loading = still;
      }
      this.reportFamily();
    }

    return content;
  }

  /**
   * Say once (and again when it changes) what Apple reports about the family.
   * A family device that never shows up is otherwise silent: the log is the
   * only way to tell "Apple lists no member" from "a member never loads".
   * Counts only, no names: they are personal data.
   */
  reportFamily() {
    const { members, loading } = this.family;
    let summary;
    if (members === null) {
      summary = 'Family Sharing: Find My sent no family information';
    } else if (members === 0) {
      summary = 'Family Sharing: Apple lists no family member for this account';
    } else if (loading.length > 0) {
      summary =
        `Family Sharing: Apple lists ${members} member(s), ${loading.length} of them still ` +
        'loading (their devices show up once loaded, a member who does not share their ' +
        'location never does)';
    } else {
      summary = `Family Sharing: Apple lists ${members} member(s), all loaded`;
    }
    if (summary !== this.familySummary) {
      this.familySummary = summary;
      logger.info(summary);
    }
  }

  /** Make one device play the Find My sound. */
  async playSound(deviceId) {
    if (!this.findMyUrl()) {
      throw new SessionExpiredError('Not signed in to Find My');
    }

    const response = await this.findMyRequest('playSound', {
      device: deviceId,
      subject: 'Gladys is looking for this device',
      clientContext: this.clientContext(),
    });

    if (response.status === 401 || response.status === 421 || response.status === 450) {
      throw new SessionExpiredError('The iCloud session expired while ringing the device');
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Find My refused to ring the device: ${readErrorMessage(response.body, response.status)}`,
      );
    }
  }

  /**
   * Show a message on the screen of one device — the "Display a message"
   * option of the lost mode on icloud.com, without locking anything.
   *
   * @param {string} deviceId the Apple device id
   * @param {string} text the message shown on the device
   * @param {{ sound?: boolean }} [options] also play the Find My sound
   */
  async sendMessage(deviceId, text, { sound = false } = {}) {
    if (!this.findMyUrl()) {
      throw new SessionExpiredError('Not signed in to Find My');
    }

    const response = await this.findMyRequest('sendMessage', {
      device: deviceId,
      subject: 'Gladys',
      text,
      // Without it, Apple replaces the text with its own generic message.
      userText: true,
      sound: Boolean(sound),
      clientContext: this.clientContext(),
    });

    if (response.status === 401 || response.status === 421 || response.status === 450) {
      throw new SessionExpiredError('The iCloud session expired while sending the message');
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(
        `Find My refused to show the message: ${readErrorMessage(response.body, response.status)}`,
      );
    }
  }
}
