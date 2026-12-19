import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AppleDeviceTracker, TRACKER_HEALTH, TRACKER_STATUS } from '../src/tracker.js';
import {
  AuthenticationError,
  ICloudUnavailableError,
  LOGIN_STATUS,
  SessionExpiredError,
} from '../src/icloud/client.js';
import { FEATURE, deviceExternalId, featureExternalId } from '../src/devices/index.js';
import { normalizeConfig } from '../src/config.js';
import { createFakeGladys, fakeFindMyDevice } from './helpers/fakeGladys.js';

const CONFIG = normalizeConfig({
  apple_id: 'john@example.com',
  apple_password: 'hunter2',
  home_latitude: 48.8566,
  home_longitude: 2.3522,
  home_radius: 150,
  poll_frequency: 300,
});

/** A stand-in for ICloudClient: no network, fully scripted. */
function createFakeClient({ loginStatus = LOGIN_STATUS.CONNECTED, devices = [] } = {}) {
  const client = {
    calls: {
      login: 0,
      fetchDevices: 0,
      playSound: [],
      sendMessage: [],
      forget: 0,
      requestCode: 0,
      saveSession: 0,
    },
    devices,
    loginStatus,
    failNextFetchWith: null,
    /** The options of every login() call, so a test can assert `force`. */
    loginOptions: [],
    async login(options = {}) {
      client.calls.login += 1;
      client.loginOptions.push(options);
      return client.loginStatus;
    },
    async fetchDevices() {
      client.calls.fetchDevices += 1;
      if (client.failNextFetchWith) {
        const error = client.failNextFetchWith;
        client.failNextFetchWith = null;
        throw error;
      }
      return client.devices;
    },
    async playSound(id) {
      client.calls.playSound.push(id);
    },
    async sendMessage(id, text, options) {
      client.calls.sendMessage.push({ id, text, options });
    },
    async forgetSession() {
      client.calls.forget += 1;
    },
    async submitSecurityCode() {},
    twoFactorTarget: null,
    /** What the next resend does: null = a new sign-in that needed no code. */
    resendAnswer: undefined,
    async resendSecurityCode() {
      client.calls.requestCode += 1;
      if (client.resendAnswer === null) {
        return null;
      }
      client.twoFactorTarget = { en: 'your trusted Apple devices', fr: 'vos appareils' };
      return client.twoFactorTarget;
    },
    isAuthenticated() {
      return client.resendAnswer === null;
    },
    async saveSession() {
      client.calls.saveSession += 1;
    },
  };
  return client;
}

function createTracker(options = {}) {
  const gladys = createFakeGladys();
  const client = createFakeClient(options);
  let clock = options.startTime ?? 1_000_000;
  // What index.js turns into the connection status of the Configuration screen.
  const health = [];
  const tracker = new AppleDeviceTracker(gladys, {
    createClient: () => client,
    now: () => clock,
    onHealth: async (code, error) => health.push({ code, error }),
    ...(options.timers ?? {}),
    ...(options.logger ? { logger: options.logger } : {}),
  });
  return { gladys, client, tracker, health, advance: (ms) => (clock += ms) };
}

test('start() signs in, publishes the devices and their states', async () => {
  const { gladys, tracker } = createTracker({ devices: [fakeFindMyDevice()] });

  const status = await tracker.start(CONFIG);

  assert.equal(status, TRACKER_STATUS.CONNECTED);
  assert.equal(tracker.devices.length, 1);
  assert.equal(gladys.discovered.length, 1, 'the catalog is published once');
  assert.ok(gladys.published.some((s) => s.featureExternalId.endsWith(':presence')));
});

test('requestSecurityCode() asks Apple again and persists the mode', async () => {
  const { client, tracker } = createTracker({ loginStatus: LOGIN_STATUS.TWO_FACTOR_REQUIRED });

  assert.equal(tracker.hasClient(), false, 'nothing to ask before a sign-in');
  await assert.rejects(() => tracker.requestSecurityCode());

  await tracker.start(CONFIG);
  const target = await tracker.requestSecurityCode();

  assert.equal(client.calls.requestCode, 1);
  assert.equal(client.calls.saveSession, 1, 'the SMS mode must survive a restart');
  assert.equal(tracker.twoFactorTarget, target);
});

test('a new code that ends in a sign-in without code connects the tracker', async () => {
  const { client, tracker } = createTracker({
    loginStatus: LOGIN_STATUS.TWO_FACTOR_REQUIRED,
    devices: [fakeFindMyDevice()],
  });
  await tracker.start(CONFIG);
  client.resendAnswer = null;

  try {
    assert.equal(await tracker.requestSecurityCode(), null);
    assert.equal(tracker.isConnected(), true);
    assert.equal(client.calls.fetchDevices, 1, 'Find My is read right away');
    assert.equal(tracker.devices.length, 1);
  } finally {
    tracker.stop();
  }
});

test('start() stops at the two-factor step without calling Find My', async () => {
  const { client, tracker } = createTracker({ loginStatus: LOGIN_STATUS.TWO_FACTOR_REQUIRED });

  const status = await tracker.start(CONFIG);

  assert.equal(status, TRACKER_STATUS.TWO_FACTOR_REQUIRED);
  assert.equal(tracker.isConnected(), false);
  assert.equal(client.calls.fetchDevices, 0);
});

test('the iCloud session is persisted in the Gladys config', async () => {
  const { gladys, tracker } = createTracker();
  tracker.config = CONFIG;
  await tracker.saveSession({ sessionToken: 'abc' });

  assert.deepEqual(gladys.configs, [{ icloud_session: '{"sessionToken":"abc"}' }]);
});

test('a saved session is restored and handed to the client', async () => {
  const gladys = createFakeGladys();
  let received = null;
  const tracker = new AppleDeviceTracker(gladys, {
    createClient: (options) => {
      received = options;
      return createFakeClient();
    },
  });

  await tracker.start(normalizeConfig({ ...CONFIG, icloud_session: '{"sessionToken":"saved"}' }));
  assert.equal(received.session.sessionToken, 'saved');
});

test('an unreadable saved session does not stop the sign-in', async () => {
  const gladys = createFakeGladys();
  let received = null;
  const tracker = new AppleDeviceTracker(gladys, {
    createClient: (options) => {
      received = options;
      return createFakeClient();
    },
  });

  await tracker.start(normalizeConfig({ ...CONFIG, icloud_session: 'not json' }));
  assert.deepEqual(received.session, {});
});

test('Gladys polling every device only triggers ONE call to Apple', async () => {
  const devices = [
    fakeFindMyDevice({ id: 'A' }),
    fakeFindMyDevice({ id: 'B' }),
    fakeFindMyDevice({ id: 'C' }),
  ];
  const { client, tracker } = createTracker({ devices });
  await tracker.start(CONFIG);
  assert.equal(client.calls.fetchDevices, 1);

  // Gladys calls onPoll once per device, back to back.
  await Promise.all([tracker.refresh(), tracker.refresh(), tracker.refresh()]);

  assert.equal(client.calls.fetchDevices, 1, 'the cached result is reused');
});

test('a refresh past the poll interval calls Apple again', async () => {
  const { client, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  // Gladys ticks every minute whatever the setting: those early ticks are
  // answered from the cache.
  advance(240_000); // 4 minutes, still under the 300 s interval
  await tracker.refresh();
  assert.equal(client.calls.fetchDevices, 1);

  advance(60_000); // the fifth tick, past it
  await tracker.refresh();
  assert.equal(client.calls.fetchDevices, 2);
});

test('concurrent refreshes share the same in-flight request', async () => {
  const { client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  // start() already made one call; the two forced refreshes below share a
  // single one because the second joins the in-flight request.
  await Promise.all([tracker.refresh({ force: true }), tracker.refresh({ force: true })]);
  assert.equal(client.calls.fetchDevices, 2);
});

test('unchanged values are not published again', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const firstBatch = gladys.published.length;
  assert.ok(firstBatch > 0);

  // Same position, same battery: only the position age moves.
  client.devices = [fakeFindMyDevice()];
  await tracker.refresh({ force: true });

  const republished = gladys.published.slice(firstBatch).map((s) => s.featureExternalId);
  assert.ok(
    republished.every((id) => id.endsWith(':last-seen')),
    `only the position age should change, got ${republished.join(', ')}`,
  );
});

test('an unchanged value is published again once Gladys would call it outdated', async (t) => {
  // The heartbeat is the SDK's (publishChangedStates), dated by the real clock.
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const { gladys, client, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const firstBatch = gladys.published.length;

  // Nothing moved for half an hour: Gladys must still hear about it, otherwise
  // the dashboard ends up showing "no recent value" on a device that is simply
  // sitting at home.
  client.devices = [fakeFindMyDevice()];
  advance(30 * 60 * 1000);
  t.mock.timers.tick(30 * 60 * 1000);
  await tracker.refresh({ force: true });

  const republished = gladys.published.slice(firstBatch).map((s) => s.featureExternalId);
  assert.ok(republished.some((id) => id.endsWith(':presence')));
  assert.ok(republished.some((id) => id.endsWith(':battery')));
});

test('deviceCreated() gives the freshly created device its values right away', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const firstBatch = gladys.published.length;
  const externalId = tracker.externalIdOf(tracker.devices[0]);

  // The user has just added the device in Gladys: the states published before
  // that were dropped by the host, so everything is published again — without
  // calling Apple, and without waiting for the first poll.
  await tracker.deviceCreated(externalId);

  const republished = gladys.published.slice(firstBatch).map((s) => s.featureExternalId);
  assert.ok(republished.some((id) => id.endsWith(':presence')));
  assert.ok(republished.some((id) => id.endsWith(':battery')));
  assert.equal(client.calls.fetchDevices, 1, 'no extra call to Apple');

  // The event is not replayed: a second creation of the same device is a no-op.
  const secondBatch = gladys.published.length;
  await tracker.deviceCreated(externalId);
  assert.equal(gladys.published.length, secondBatch);
});

test('resync() republishes the devices the user created while we were away', async () => {
  const { gladys, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const firstBatch = gladys.published.length;

  // A device created while the container was down: we never saw the event, and
  // the values published before it existed were dropped. The SDK device list is
  // what tells us it is real now.
  gladys.devices = [{ external_id: tracker.externalIdOf(tracker.devices[0]) }];
  await tracker.resync();

  const republished = gladys.published.slice(firstBatch).map((s) => s.featureExternalId);
  assert.ok(republished.some((id) => id.endsWith(':presence')));
});

test('the first poll of a device publishes its states again, straight from the cache', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const firstBatch = gladys.published.length;
  const externalId = tracker.externalIdOf(tracker.devices[0]);

  // Catch-up path: the creation event was missed (container restarted since),
  // so the first poll republishes everything from the still-fresh cache.
  await tracker.pollDevice(externalId);

  const republished = gladys.published.slice(firstBatch).map((s) => s.featureExternalId);
  assert.ok(republished.some((id) => id.endsWith(':presence')));
  assert.equal(client.calls.fetchDevices, 1, 'no extra call to Apple');

  // The next polls are ordinary ticks again.
  const secondBatch = gladys.published.length;
  await tracker.pollDevice(externalId);
  assert.equal(gladys.published.length, secondBatch, 'nothing changed, nothing published');
});

test('the catalog is re-published when a new Apple device shows up', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  assert.equal(gladys.discovered.length, 1);

  await tracker.refresh({ force: true });
  assert.equal(gladys.discovered.length, 1, 'an unchanged list is not re-published');

  client.devices = [fakeFindMyDevice({ id: 'A' }), fakeFindMyDevice({ id: 'B', name: 'iPad' })];
  await tracker.refresh({ force: true });
  assert.equal(gladys.discovered.length, 2);
  assert.equal(gladys.discovered[1].length, 2);
});

test('presence keeps its hysteresis across two refreshes', async () => {
  const justOutside = (id) =>
    fakeFindMyDevice({
      id,
      location: {
        // ~160 m north of home: inside the 125% leave margin of a 150 m radius.
        latitude: 48.8566 + 0.00144,
        longitude: 2.3522,
        horizontalAccuracy: 10,
        timeStamp: Date.now(),
      },
    });

  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  assert.equal(tracker.presence.get('A'), true);

  client.devices = [justOutside('A')];
  await tracker.refresh({ force: true });

  assert.equal(tracker.presence.get('A'), true, 'GPS noise does not send the device away');
  assert.ok(
    !gladys.published
      .slice(1)
      .some((s) => s.featureExternalId.endsWith(':presence') && s.state === 0),
  );
});

test('an expired session is renewed once, then the refresh is retried', async () => {
  const { client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const loginsBefore = client.calls.login;

  client.failNextFetchWith = new SessionExpiredError('expired');
  await tracker.refresh({ force: true });

  assert.equal(client.calls.login, loginsBefore + 1, 'signed in again');
  assert.equal(tracker.devices.length, 1, 'the refresh went through after the new sign-in');
  // Apple still renews that session on its sign-in endpoint even though Find My
  // rejects it, so reusing it here retried the exact same failure for ever.
  assert.equal(client.loginOptions.at(-1).force, true, 'a full sign-in was asked for');
});

test('an expired session that needs a new code surfaces as such', async () => {
  const { client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  client.failNextFetchWith = new SessionExpiredError('expired');
  client.loginStatus = LOGIN_STATUS.TWO_FACTOR_REQUIRED;

  await assert.rejects(() => tracker.refresh({ force: true }), /two-factor/);
  assert.equal(tracker.status, TRACKER_STATUS.TWO_FACTOR_REQUIRED);
});

test('a non-session error is propagated instead of triggering a sign-in loop', async () => {
  const { client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const loginsBefore = client.calls.login;

  client.failNextFetchWith = new Error('Find My is down');
  await assert.rejects(() => tracker.refresh({ force: true }), /Find My is down/);
  assert.equal(client.calls.login, loginsBefore);
});

test('a first refresh that fails still arms the refresh loop', async () => {
  // The sign-in worked, so the account is fine: the integration must keep
  // trying instead of staying silent until the container restarts.
  const { client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  client.failNextFetchWith = new Error('Find My is down');

  await assert.rejects(() => tracker.start(CONFIG), /Find My is down/);
  assert.ok(tracker.pollTimer, 'the refresh loop is running');

  await tracker.refresh({ force: true });
  assert.equal(tracker.devices.length, 1, 'the next refresh recovered on its own');
  tracker.stopPolling();
});

test('a first refresh that needs a two-factor code does not arm the loop', async () => {
  const { client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  // The saved session gets the tracker started, then Find My refuses it and the
  // sign-in behind that refusal comes back asking for a code.
  client.failNextFetchWith = new SessionExpiredError('expired');
  const signIn = client.login;
  client.login = async (options) => {
    const status = await signIn(options);
    client.loginStatus = LOGIN_STATUS.TWO_FACTOR_REQUIRED;
    return status;
  };

  await assert.rejects(() => tracker.start(CONFIG), /two-factor/);
  assert.equal(tracker.status, TRACKER_STATUS.TWO_FACTOR_REQUIRED);
  assert.equal(tracker.pollTimer, null, 'only the user can unblock this one');
});

test('ring() sends the Find My sound to the right Apple device', async () => {
  const devices = [fakeFindMyDevice({ id: 'A' }), fakeFindMyDevice({ id: 'B', name: 'iPad' })];
  const { gladys, client, tracker } = createTracker({ devices });
  await tracker.start(CONFIG);

  const rung = await tracker.ring(deviceExternalId(gladys, 'B'));

  assert.equal(rung.name, 'iPad');
  assert.deepEqual(client.calls.playSound, ['B']);
});

test('ring() explains itself when the device left the Find My list', async () => {
  const { tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  await assert.rejects(() => tracker.ring('apple-device:unknown'), /not in the Find My list/);
});

test('pressing the ring button plays the Find My sound', async () => {
  const devices = [fakeFindMyDevice({ id: 'A' }), fakeFindMyDevice({ id: 'B', name: 'iPad' })];
  const { gladys, client, tracker } = createTracker({ devices });
  await tracker.start(CONFIG);
  const deviceId = deviceExternalId(gladys, 'B');
  const ringId = featureExternalId(gladys, 'B', FEATURE.RING);

  const rung = await tracker.setFeatureValue(deviceId, ringId);

  assert.equal(rung.name, 'iPad');
  assert.deepEqual(client.calls.playSound, ['B']);
});

test('a second press rings again: the button holds no state to get stuck on', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  const deviceId = deviceExternalId(gladys, 'A');
  const ringId = featureExternalId(gladys, 'A', FEATURE.RING);

  await tracker.setFeatureValue(deviceId, ringId);
  await tracker.setFeatureValue(deviceId, ringId);

  assert.deepEqual(client.calls.playSound, ['A', 'A']);
});

test('a command on a measurement is refused, not silently ignored', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  const deviceId = deviceExternalId(gladys, 'A');
  const presenceId = featureExternalId(gladys, 'A', FEATURE.PRESENCE);

  await assert.rejects(() => tracker.setFeatureValue(deviceId, presenceId), /read-only/);
  assert.deepEqual(client.calls.playSound, []);
});

test('a command on a device that left the Find My list explains itself', async () => {
  const { gladys, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  const ringId = featureExternalId(gladys, 'GONE', FEATURE.RING);

  await assert.rejects(
    () => tracker.setFeatureValue(deviceExternalId(gladys, 'GONE'), ringId),
    /not in the Find My list/,
  );
});

test('forgetSession() clears every cached trace of the account', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  await tracker.forgetSession();

  assert.equal(client.calls.forget, 1);
  assert.equal(tracker.status, TRACKER_STATUS.DISCONNECTED);
  assert.deepEqual(tracker.devices, []);
  assert.equal(tracker.presence.size, 0);
  assert.equal(gladys.publishedStates.size, 0);
});

test('refresh() does nothing while the integration is not connected', async () => {
  const { client, tracker } = createTracker({ loginStatus: LOGIN_STATUS.TWO_FACTOR_REQUIRED });
  await tracker.start(CONFIG);
  await tracker.refresh({ force: true });
  assert.equal(client.calls.fetchDevices, 0);
});

test('the last known position survives a refresh where Apple locates nothing', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  // Same device, but Apple could not reach it this time: no `location` at all.
  client.devices = [fakeFindMyDevice({ location: null })];
  gladys.published.length = 0;
  await tracker.refresh({ force: true });

  const [device] = tracker.devices;
  assert.ok(device.location, 'the device keeps the position of the previous refresh');
  assert.equal(device.location.latitude, 48.8566);
});

test('the last known battery survives a refresh where Apple reports none', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  // Apple could not reach the phone this time, so it answers with its default
  // `batteryLevel: 0`. Publishing that 0 is what fired the "battery below 10%"
  // alerts: the last real level is kept instead.
  client.devices = [fakeFindMyDevice({ batteryLevel: 0, batteryStatus: 'Unknown' })];
  gladys.published.length = 0;
  await tracker.refresh({ force: true });

  assert.equal(tracker.devices[0].batteryLevel, 87);
  assert.equal(tracker.devices[0].charging, false, 'the charging state is kept too');
  const batteryStates = gladys.published.filter((s) => s.featureExternalId.endsWith(':battery'));
  assert.ok(
    batteryStates.every((s) => s.state === 87),
    'no 0% is ever published',
  );
});

test('a device discovered without a battery gets its battery feature later', async () => {
  const { gladys, client, tracker } = createTracker({
    devices: [fakeFindMyDevice({ batteryLevel: 0, batteryStatus: 'Unknown' })],
  });
  await tracker.start(CONFIG);

  const firstCatalog = gladys.discovered.at(-1);
  assert.equal(
    firstCatalog[0].features.find((f) => f.external_id.endsWith(':battery')),
    undefined,
  );

  // Apple reaches the phone on the next cycle: the catalog is published again,
  // this time with the battery row.
  client.devices = [fakeFindMyDevice()];
  await tracker.refresh({ force: true });

  const secondCatalog = gladys.discovered.at(-1);
  assert.ok(secondCatalog[0].features.find((f) => f.external_id.endsWith(':battery')));
});

test('a slow call to Apple does not make the next tick skip a refresh', async () => {
  const { client, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  const config = normalizeConfig({ ...CONFIG, poll_frequency: 60 });

  // Apple answers in 8 s: measured from the END of the call, the next tick (60 s
  // after the previous one) looked too early and the values were refreshed
  // every 120 s instead of every 60 s.
  const slowFetch = client.fetchDevices;
  client.fetchDevices = async (...args) => {
    advance(8_000);
    return slowFetch(...args);
  };

  await tracker.start(config);
  assert.equal(client.calls.fetchDevices, 1);

  // 60 s after the tick that started that slow call.
  advance(52_000);
  await tracker.refresh();
  assert.equal(client.calls.fetchDevices, 2, 'the tick refreshes on time');

  tracker.stopPolling();
});

test('a failed refresh does not hold the next tick back', async () => {
  const { client, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  client.failNextFetchWith = new Error('Apple is down');
  advance(300_000);
  await assert.rejects(() => tracker.refresh());

  // The next Gladys tick, one minute later.
  advance(60_000);
  await tracker.refresh();
  assert.equal(client.calls.fetchDevices, 3, 'the failure is retried on the next tick');

  tracker.stopPolling();
});

test('a device deleted then created again gets its values back straight away', async () => {
  const { gladys, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const externalId = tracker.externalIdOf(tracker.devices[0]);
  await tracker.deviceCreated(externalId, { force: true });

  // Deleting a device and adding it again is how the user picks up a change in
  // its feature list: the new features hold no value at all, so this creation
  // is a real one even though we already served that external_id — the guard
  // that took it for a duplicate left the device empty on the dashboard.
  const before = gladys.published.length;
  await tracker.deviceCreated(externalId, { force: true });

  const republished = gladys.published.slice(before).map((s) => s.featureExternalId);
  assert.ok(
    republished.some((id) => id.endsWith(':presence')),
    'the presence is published again',
  );
  assert.ok(republished.some((id) => id.endsWith(':battery')));
});

test('the creation event does not publish again what the first poll just did', async () => {
  const { gladys, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const externalId = tracker.externalIdOf(tracker.devices[0]);

  // Gladys polls a device it just created before announcing the creation: the
  // poll already gave it all its values, a second burst would only add writes
  // to the database of Gladys while the user adds the next device.
  const before = gladys.published.length;
  await tracker.pollDevice(externalId);
  const afterPoll = gladys.published.length;
  assert.ok(afterPoll > before, 'the first poll publishes the device');
  await tracker.deviceCreated(externalId, { force: true });
  assert.equal(gladys.published.length, afterPoll, 'nothing published twice');

  // A later creation (deleted then added again) is a real one.
  advance(10_000);
  await tracker.deviceCreated(externalId, { force: true });
  assert.ok(gladys.published.length > afterPoll);
});

test('a creation event long after the first poll still publishes the device', async () => {
  const { gladys, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const externalId = tracker.externalIdOf(tracker.devices[0]);

  // First poll after a restart (the catch-up path), then the user deletes and
  // creates the device again much later, the delete event missed.
  await tracker.pollDevice(externalId);
  advance(5 * 60_000);
  const before = gladys.published.length;
  await tracker.deviceCreated(externalId, { force: true });

  const republished = gladys.published.slice(before).map((s) => s.featureExternalId);
  assert.ok(republished.some((id) => id.endsWith(':presence')));
});

test('forgetDevice() drops what was remembered for the deleted device only', async () => {
  const devices = [fakeFindMyDevice({ id: 'A' }), fakeFindMyDevice({ id: 'B', name: 'iPad' })];
  const { gladys, tracker } = createTracker({ devices });
  await tracker.start(CONFIG);
  const gone = deviceExternalId(gladys, 'A');
  const kept = deviceExternalId(gladys, 'B');

  tracker.forgetDevice(gone);

  const remembered = [...gladys.publishedStates.keys()];
  assert.ok(!remembered.some((key) => key.startsWith(`${gone}:`)));
  assert.ok(remembered.some((key) => key.startsWith(`${kept}:`)));
});

test('a session Apple will not renew without a code stops being a silent freeze', async () => {
  const { client, tracker, health } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  assert.equal(health.at(-1).code, TRACKER_HEALTH.OK);

  // The trust token expired too: Apple asks for a new code, so nothing will be
  // refreshed until the user types it. The Configuration screen has to say it —
  // it used to stay green while the values silently stopped moving.
  client.failNextFetchWith = new SessionExpiredError('expired');
  client.loginStatus = LOGIN_STATUS.TWO_FACTOR_REQUIRED;
  await assert.rejects(() => tracker.refresh({ force: true }));

  assert.equal(health.at(-1).code, TRACKER_HEALTH.TWO_FACTOR_REQUIRED);

  // And the news is not repeated on every tick that follows.
  const reported = health.length;
  await tracker.refresh({ force: true });
  assert.equal(health.length, reported);
});

test('a streak of failed refreshes is reported, a single hiccup is not', async () => {
  const { client, tracker, health } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  for (let attempt = 0; attempt < 2; attempt += 1) {
    client.failNextFetchWith = new Error('Find My is down');
    await assert.rejects(() => tracker.refresh({ force: true }));
  }
  assert.ok(
    !health.some((entry) => entry.code === TRACKER_HEALTH.UNREACHABLE),
    'two misses in a row are just Apple being Apple',
  );

  client.failNextFetchWith = new Error('Find My is down');
  await assert.rejects(() => tracker.refresh({ force: true }));
  assert.equal(health.at(-1).code, TRACKER_HEALTH.UNREACHABLE);

  // And the user is told when it works again.
  await tracker.refresh({ force: true });
  assert.equal(health.at(-1).code, TRACKER_HEALTH.OK);
});

test('values that stopped being refreshed are reported as such', async () => {
  const { tracker, health, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  // Whatever froze the refresh (here: the tracker is not connected any more),
  // a dashboard nobody updates must not stay green.
  tracker.status = TRACKER_STATUS.DISCONNECTED;
  advance(20 * 60 * 1000);
  await tracker.tick();

  assert.equal(health.at(-1).code, TRACKER_HEALTH.STALE);
  tracker.stopPolling();
});

test('a state Gladys refused is published again instead of being forgotten', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const accept = gladys.publishStates;

  // The host API refuses the batch (its 300 states per minute limit, a core
  // restarting): those values never reached Gladys, so they must not be
  // remembered as published.
  client.devices = [fakeFindMyDevice({ batteryLevel: 0.5 })];
  gladys.publishStates = async () => {
    throw new Error('429 too many states');
  };
  await assert.rejects(() => tracker.refresh({ force: true }));

  gladys.publishStates = accept;
  const before = gladys.published.length;
  await tracker.refresh({ force: true });

  const battery = gladys.published
    .slice(before)
    .find((state) => state.featureExternalId.endsWith(':battery'));
  assert.ok(battery, 'the battery is published again although it did not change');
  assert.equal(battery.state, 50);
});

test('a feature Gladys does not hold is not counted as published', async () => {
  const { gladys, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const externalId = tracker.externalIdOf(tracker.devices[0]);

  // The device was created in Gladys before the Charging feature existed: the
  // user has not clicked Update on the Discovery screen yet, so the host drops
  // every value published on it.
  gladys.devices = [
    {
      external_id: externalId,
      features: [
        { external_id: `${externalId}:${FEATURE.PRESENCE}` },
        { external_id: `${externalId}:${FEATURE.BATTERY}` },
      ],
    },
  ];
  gladys.published.length = 0;
  await tracker.resync();

  const first = gladys.published.map((state) => state.featureExternalId);
  assert.ok(
    first.includes(`${externalId}:${FEATURE.BATTERY}`),
    'the features Gladys holds are still published',
  );
  assert.ok(
    !first.includes(`${externalId}:${FEATURE.CHARGING}`),
    'nothing is published on a feature that does not exist',
  );

  // The user clicks Update: the feature exists now, empty. Its value must go
  // out at the next refresh even though it never changed — it used to be
  // remembered as published and stayed empty on the dashboard.
  gladys.devices[0].features.push({ external_id: `${externalId}:${FEATURE.CHARGING}` });
  gladys.published.length = 0;
  await tracker.refresh({ force: true });

  const charging = gladys.published.find(
    (state) => state.featureExternalId === `${externalId}:${FEATURE.CHARGING}`,
  );
  assert.ok(charging, 'the charging state is published as soon as the feature exists');
  assert.equal(charging.state, 0);
});

test('resync() reads the devices created in Gladys from the host', async () => {
  const { gladys, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  let calls = 0;
  gladys.getDevices = async () => {
    calls += 1;
    // A device updated while the WebSocket was down: its feature list only
    // comes back with this call.
    gladys.devices = [{ external_id: tracker.externalIdOf(tracker.devices[0]) }];
    return gladys.devices;
  };
  await tracker.resync();

  assert.equal(calls, 1, 'the device list is refreshed, not read from the cache');
  assert.ok(gladys.published.some((state) => state.featureExternalId.endsWith(':presence')));
});

// --- Scene triggers, scene actions and widgets (Gladys 5.1+) -----------------

/** A Find My entry about 5.5 km north of home: clearly away. */
const farAway = (id) =>
  fakeFindMyDevice({
    id,
    location: {
      latitude: 48.8566 + 0.05,
      longitude: 2.3522,
      horizontalAccuracy: 10,
      timeStamp: Date.now(),
    },
  });

/** Mark every device Find My reports as created by the user in Gladys. */
function createAll(gladys, tracker) {
  gladys.devices = tracker.devices.map((device) => ({ external_id: tracker.externalIdOf(device) }));
}

test('a device leaving then coming back fires one departure and one arrival', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  createAll(gladys, tracker);
  // The first reading after a start is not a move: every phone at home would
  // otherwise "arrive" again on each restart of the container.
  assert.deepEqual(gladys.sceneEvents, []);

  client.devices = [farAway('A')];
  await tracker.refresh({ force: true });
  await tracker.refresh({ force: true });
  client.devices = [fakeFindMyDevice({ id: 'A' })];
  await tracker.refresh({ force: true });

  const externalId = tracker.externalIdOf(tracker.devices[0]);
  assert.deepEqual(
    gladys.sceneEvents.map((event) => event.key),
    ['device_left_home', 'device_arrived_home'],
    'one event per move, none while the device stays away',
  );
  const [left, arrived] = gladys.sceneEvents;
  assert.equal(left.data.device, externalId, 'the filter of the trigger card');
  assert.equal(left.data.device_name, 'iPhone de Jean');
  assert.ok(left.data.distance_km > 5 && left.data.distance_km < 6);
  assert.equal(left.data.battery, 87);
  assert.equal(left.data.devices_at_home, 0);
  assert.equal(arrived.data.devices_at_home, 1);
});

test('the scene event goes out after the new presence state', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  createAll(gladys, tracker);
  const order = [];
  const publishStates = gladys.publishStates.bind(gladys);
  gladys.publishStates = async (states) => {
    order.push('states');
    return publishStates(states);
  };
  const publishSceneEvent = gladys.publishSceneEvent.bind(gladys);
  gladys.publishSceneEvent = async (key, data) => {
    order.push('event');
    return publishSceneEvent(key, data);
  };

  client.devices = [farAway('A')];
  await tracker.refresh({ force: true });

  // A scene started by the departure that reads the Presence feature must
  // already find "away" there.
  assert.deepEqual(order, ['states', 'event']);
});

test('a device not created in Gladys moves without firing any scene', async () => {
  const { gladys, client, tracker } = createTracker({
    devices: [fakeFindMyDevice({ id: 'A' }), fakeFindMyDevice({ id: 'B', name: 'iPad' })],
  });
  await tracker.start(CONFIG);
  // Only A was added to Gladys: B is a family device the user left out.
  gladys.devices = [{ external_id: tracker.externalIdOf(tracker.devices[0]) }];

  client.devices = [farAway('A'), farAway('B')];
  await tracker.refresh({ force: true });

  assert.equal(gladys.sceneEvents.length, 1);
  assert.equal(gladys.sceneEvents[0].data.device_name, 'iPhone de Jean');
});

test('a scene event Gladys refuses does not stop the states nor the next events', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  createAll(gladys, tracker);

  gladys.sceneEventError = Object.assign(new Error('Not found'), { status: 404 });
  client.devices = [farAway('A')];
  await tracker.refresh({ force: true });
  assert.equal(tracker.presence.get('A'), false, 'the departure itself is recorded');
  assert.ok(
    gladys.published.some((s) => s.featureExternalId.endsWith(':presence') && s.state === 0),
  );

  gladys.sceneEventError = null;
  client.devices = [fakeFindMyDevice({ id: 'A' })];
  await tracker.refresh({ force: true });
  assert.deepEqual(
    gladys.sceneEvents.map((event) => event.key),
    ['device_arrived_home'],
  );
});

test('iCloud asking for a new code fires the sign_in_required scene once', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);

  client.failNextFetchWith = new SessionExpiredError('expired');
  client.loginStatus = LOGIN_STATUS.TWO_FACTOR_REQUIRED;
  await assert.rejects(() => tracker.refresh({ force: true }));
  // The loop keeps running into the same wall: no scene on every tick.
  await tracker.refresh({ force: true });
  await tracker.start(CONFIG);

  assert.deepEqual(
    gladys.sceneEvents.map((event) => event.key),
    ['sign_in_required'],
  );
});

test('a start that stops at the two-factor step fires sign_in_required', async () => {
  const { gladys, tracker } = createTracker({ loginStatus: LOGIN_STATUS.TWO_FACTOR_REQUIRED });

  await tracker.start(CONFIG);

  assert.deepEqual(
    gladys.sceneEvents.map((event) => event.key),
    ['sign_in_required'],
  );
});

test('the widgets are nudged when new values are published, not otherwise', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  assert.deepEqual(gladys.widgetRefreshes, ['presence', 'device']);

  await tracker.refresh({ force: true });
  assert.equal(gladys.widgetRefreshes.length, 2, 'nothing moved: nothing to re-read');

  client.devices = [farAway('A')];
  await tracker.refresh({ force: true });
  assert.equal(gladys.widgetRefreshes.length, 4);
});

test('refreshNow() reads Find My, but never twice within 30 s', async () => {
  const { client, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(CONFIG);
  const calls = client.calls.fetchDevices;

  await tracker.refreshNow();
  assert.equal(client.calls.fetchDevices, calls, 'a read that recent is reused');

  advance(31_000);
  await tracker.refreshNow();
  assert.equal(client.calls.fetchDevices, calls + 1, 'well before the 300 s interval');
});

test('refreshNow() explains why nothing can be read while signed out', async () => {
  const { tracker } = createTracker({ loginStatus: LOGIN_STATUS.TWO_FACTOR_REQUIRED });
  await tracker.start(CONFIG);

  await assert.rejects(() => tracker.refreshNow(), /two-factor/);
});

test('sendMessage() shows the text on the right Apple device', async () => {
  const { client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);

  const device = await tracker.sendMessage(tracker.externalIdOf(tracker.devices[0]), 'A table !', {
    sound: true,
  });

  assert.equal(device.name, 'iPhone de Jean');
  assert.deepEqual(client.calls.sendMessage, [
    { id: 'A', text: 'A table !', options: { sound: true } },
  ]);
  await assert.rejects(() => tracker.sendMessage('unknown', 'hello'), /not in the Find My list/);
});

test('createdDevices() and summaryOf() give the widgets what Gladys shows', async () => {
  const { gladys, client, tracker } = createTracker({
    devices: [fakeFindMyDevice({ id: 'A' }), farAway('B')],
  });
  await tracker.start(CONFIG);
  assert.deepEqual(tracker.createdDevices(), [], 'nothing created in Gladys yet');

  createAll(gladys, tracker);
  client.devices = [fakeFindMyDevice({ id: 'A' }), farAway('B')];
  const [home, away] = tracker.createdDevices().map((device) => tracker.summaryOf(device));

  assert.equal(home.present, true);
  assert.equal(away.present, false);
  assert.ok(away.distanceKm > 5);
  assert.match(away.mapUrl, /^https:\/\/maps\.apple\.com\/\?ll=48\.906600,2\.352200/);
  assert.equal(tracker.refreshedMinutesAgo(), 0);
});

test('featureIdOf() leaves out a feature Gladys does not hold', async () => {
  const { gladys, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  const [device] = tracker.devices;
  const battery = featureExternalId(gladys, 'A', FEATURE.BATTERY);

  assert.equal(tracker.featureIdOf(device, FEATURE.BATTERY), battery, 'unknown list: assumed');

  gladys.devices = [{ external_id: tracker.externalIdOf(device), features: [] }];
  assert.equal(tracker.featureIdOf(device, FEATURE.BATTERY), null);
});

test('a restart does not make every phone at home arrive again', async () => {
  const { gladys, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  // Created in Gladys long ago: the first reading after the start is not a move.
  gladys.devices = [{ external_id: deviceExternalId(gladys, 'A') }];

  await tracker.start(CONFIG);

  assert.equal(tracker.presence.get('A'), true);
  assert.deepEqual(gladys.sceneEvents, []);
});

test('a departure is not lost when Gladys refuses the states', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  createAll(gladys, tracker);

  // The host rate-limits states: the presence is recorded all the same, so the
  // next refresh would see no change and the move would never be announced.
  gladys.publishStates = async () => {
    throw Object.assign(new Error('Too many requests'), { status: 429 });
  };
  client.devices = [farAway('A')];
  await assert.rejects(() => tracker.refresh({ force: true }), /Too many/);

  assert.deepEqual(
    gladys.sceneEvents.map((event) => event.key),
    ['device_left_home'],
  );
});

/** Timers that only fire when the test says so. */
function createFakeTimers() {
  const scheduled = [];
  const cleared = [];
  return {
    scheduled,
    cleared,
    deps: {
      setTimeout: (fn, delay) => {
        const handle = { fn, delay };
        scheduled.push(handle);
        return handle;
      },
      clearTimeout: (handle) => cleared.push(handle),
    },
  };
}

test('a sign-in that fails on the network at startup recovers on its own', async () => {
  const timers = createFakeTimers();
  const { client, tracker } = createTracker({
    devices: [fakeFindMyDevice()],
    timers: timers.deps,
  });
  // The container started before the network: the first two sign-ins fail.
  const signIn = client.login;
  let outages = 2;
  client.login = async (options) => {
    if (outages > 0) {
      outages -= 1;
      throw new TypeError('fetch failed');
    }
    return signIn(options);
  };

  await assert.rejects(() => tracker.start(CONFIG), /fetch failed/);
  assert.equal(timers.scheduled.length, 1, 'a retry is scheduled');
  assert.equal(timers.scheduled[0].delay, 60_000);
  assert.equal(tracker.startRetryMinutes, 1);

  await timers.scheduled[0].fn();
  assert.equal(timers.scheduled.length, 2, 'still down: the next one waits longer');
  assert.equal(timers.scheduled[1].delay, 5 * 60_000);

  await timers.scheduled[1].fn();
  assert.equal(tracker.isConnected(), true, 'signed in without the user doing anything');
  assert.equal(tracker.devices.length, 1);
  assert.ok(tracker.pollTimer, 'the refresh loop is armed');
  assert.equal(timers.scheduled.length, 2, 'nothing more to retry');
  assert.equal(tracker.startRetryMinutes, null);
  tracker.stop();
});

test('the startup retry waits 1, 5, 15, 30, 60 then 120 min, and stays at 120', async () => {
  const timers = createFakeTimers();
  const { client, tracker } = createTracker({ timers: timers.deps });
  client.login = async () => {
    throw new ICloudUnavailableError('iCloud is unavailable: HTTP 503');
  };

  await assert.rejects(() => tracker.start(CONFIG));
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await timers.scheduled.at(-1).fn();
  }
  assert.deepEqual(
    timers.scheduled.map((timer) => timer.delay / 60_000),
    [1, 5, 15, 30, 60, 120, 120],
  );
});

test('a sign-in Apple refused, or one waiting for a code, is not retried', async () => {
  const refused = createFakeTimers();
  const first = createTracker({ timers: refused.deps });
  first.client.login = async () => {
    throw new AuthenticationError('iCloud rejected the Apple ID or the password');
  };
  await assert.rejects(() => first.tracker.start(CONFIG));
  assert.equal(refused.scheduled.length, 0, 'retrying refused credentials risks a lock');

  const twoFactor = createFakeTimers();
  const second = createTracker({
    loginStatus: LOGIN_STATUS.TWO_FACTOR_REQUIRED,
    timers: twoFactor.deps,
  });
  await second.tracker.start(CONFIG);
  assert.equal(twoFactor.scheduled.length, 0, 'only the user can type the code');
});

test('a pending startup retry is dropped when the session is forgotten', async () => {
  const timers = createFakeTimers();
  const { client, tracker } = createTracker({ timers: timers.deps });
  client.login = async () => {
    throw new TypeError('fetch failed');
  };
  await assert.rejects(() => tracker.start(CONFIG));

  await tracker.forgetSession();

  assert.deepEqual(timers.cleared, [timers.scheduled[0]]);
  assert.equal(tracker.startRetryMinutes, null);
});

test('a Find My that keeps failing is asked less and less often', async () => {
  const { client, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(normalizeConfig({ ...CONFIG, poll_frequency: 60 }));
  client.fetchDevices = async () => {
    client.calls.fetchDevices += 1;
    throw new Error('Find My is down');
  };

  // One Gladys tick a minute for an hour: it used to be sixty calls to Apple.
  for (let minute = 0; minute < 60; minute += 1) {
    advance(60_000);
    await tracker.refresh().catch(() => {});
  }

  // 1, 2, 4, 8, 16 then 30 min apart: a handful of attempts, not sixty.
  assert.ok(client.calls.fetchDevices <= 8, `${client.calls.fetchDevices} calls`);
  assert.ok(client.calls.fetchDevices >= 5, 'but it keeps trying');

  // Back to the normal pace as soon as Apple answers again.
  client.fetchDevices = async () => [fakeFindMyDevice()];
  advance(30 * 60_000);
  await tracker.refresh();
  assert.equal(tracker.retryNotBefore, 0);
  tracker.stopPolling();
});

test('a session Find My keeps refusing costs one full sign-in per 15 min, not per minute', async () => {
  const { client, tracker, advance } = createTracker({ devices: [fakeFindMyDevice()] });
  await tracker.start(normalizeConfig({ ...CONFIG, poll_frequency: 60 }));
  // Apple answers 450 whatever the session, freshly signed in or not.
  client.fetchDevices = async () => {
    throw new SessionExpiredError('expired');
  };
  const forcedSignIns = () => client.loginOptions.filter((options) => options.force).length;

  await assert.rejects(() => tracker.refresh({ force: true }), /expired/);
  assert.equal(forcedSignIns(), 1);

  // Even forced refreshes (a button pressed again and again) wait for the window.
  for (let minute = 0; minute < 14; minute += 1) {
    advance(60_000);
    await assert.rejects(() => tracker.refresh({ force: true }), /next sign-in attempt/);
  }
  assert.equal(forcedSignIns(), 1, 'no password sign-in inside the window');

  advance(60_000);
  await assert.rejects(() => tracker.refresh({ force: true }), /expired/);
  assert.equal(forcedSignIns(), 2, 'a new attempt once the window is over');
  tracker.stopPolling();
});

test('ringing right after the session expired signs in again and rings', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  const ring = client.playSound;
  let expired = true;
  client.playSound = async (id) => {
    if (expired) {
      expired = false;
      throw new SessionExpiredError('expired');
    }
    return ring(id);
  };

  await tracker.ring(deviceExternalId(gladys, 'A'));

  assert.deepEqual(client.calls.playSound, ['A'], 'the sound was played after all');
  assert.equal(client.loginOptions.at(-1).force, true, 'through a full sign-in');
  tracker.stopPolling();
});

test('a ring refused while a code is awaited does not ask Apple for another one', async () => {
  const { gladys, client, tracker } = createTracker({ devices: [fakeFindMyDevice({ id: 'A' })] });
  await tracker.start(CONFIG);
  tracker.status = TRACKER_STATUS.TWO_FACTOR_REQUIRED;
  const logins = client.calls.login;
  client.playSound = async () => {
    throw new SessionExpiredError('Not signed in to Find My');
  };

  await assert.rejects(() => tracker.ring(deviceExternalId(gladys, 'A')), SessionExpiredError);
  assert.equal(client.calls.login, logins);
  tracker.stopPolling();
});

test('a poll before the sign-in neither warns nor uses up the catch-up', async () => {
  const warnings = [];
  const logger = { debug() {}, info() {}, warn: (message) => warnings.push(message), error() {} };
  const timers = createFakeTimers();
  const { gladys, client, tracker } = createTracker({
    devices: [fakeFindMyDevice()],
    timers: timers.deps,
    logger,
  });
  const login = client.login;
  client.login = async () => {
    throw new ICloudUnavailableError('iCloud sign-in is unavailable: HTTP 503');
  };
  await assert.rejects(() => tracker.start(CONFIG));
  const externalId = deviceExternalId(gladys, fakeFindMyDevice().id);

  // Gladys polls the devices it knows while Apple answers 503.
  await tracker.pollDevice(externalId);
  assert.deepEqual(
    warnings.filter((message) => message.includes('not in the Find My list')),
    [],
    'an empty list before any sign-in says nothing about the device',
  );

  // Apple answers again: the first poll after the sign-in is still the catch-up.
  client.login = login;
  await timers.scheduled.at(-1).fn();
  assert.equal(tracker.status, TRACKER_STATUS.CONNECTED);
  const firstBatch = gladys.published.length;
  await tracker.pollDevice(externalId);
  const republished = gladys.published.slice(firstBatch).map((s) => s.featureExternalId);
  assert.ok(republished.some((id) => id.endsWith(':presence')));
  tracker.stop();
});

/** A tracker whose sign-in keeps failing on Apple's 503, as after a restart. */
function createFailingTracker({ saved, startTime } = {}) {
  const timers = createFakeTimers();
  const setup = createTracker({ timers: timers.deps, startTime });
  setup.client.login = async () => {
    setup.client.calls.login = (setup.client.calls.login ?? 0) + 1;
    throw new ICloudUnavailableError('iCloud sign-in is unavailable: HTTP 503');
  };
  const config = { ...CONFIG, signin_retry: saved ?? '' };
  return { ...setup, timers, config };
}

test('a failed sign-in saves where the retry stands, and a success erases it', async () => {
  const { gladys, client, tracker, timers, config } = createFailingTracker();
  await assert.rejects(() => tracker.start(config));

  const saved = JSON.parse(gladys.configs.at(-1).signin_retry);
  assert.equal(saved.failures, 1);
  assert.equal(saved.nextAttemptAt, 1_000_000 + 60_000);
  assert.match(saved.error, /HTTP 503/);

  client.login = async () => LOGIN_STATUS.CONNECTED;
  await timers.scheduled.at(-1).fn();
  assert.equal(tracker.status, TRACKER_STATUS.CONNECTED);
  assert.deepEqual(gladys.configs.at(-1), { signin_retry: '' });
  tracker.stop();
});

test('after a restart, a pending retry keeps waiting and its delays go on', async () => {
  // The previous run failed twice; its next attempt was due 3 min from now.
  const saved = JSON.stringify({
    failures: 2,
    nextAttemptAt: 1_000_000 + 3 * 60_000,
    error: 'iCloud sign-in is unavailable: HTTP 503',
  });
  const { client, tracker, timers, config } = createFailingTracker({ saved });

  await assert.rejects(() => tracker.start(config), ICloudUnavailableError);
  assert.equal(client.calls.login ?? 0, 0, 'the restart is not one more attempt at Apple');
  assert.equal(tracker.startRetryMinutes, 3);
  assert.equal(timers.scheduled.at(-1).delay, 3 * 60_000);

  // Gladys reconnecting meanwhile does not call Apple either.
  await assert.rejects(() => tracker.start(config));
  assert.equal(client.calls.login ?? 0, 0);

  // The due attempt fails: the third delay follows, not 1 min again.
  await timers.scheduled.at(-1).fn();
  assert.equal(client.calls.login, 1);
  assert.equal(timers.scheduled.at(-1).delay, 15 * 60_000);
  tracker.stop();
});

test('a button signs in at once, even while a retry is pending', async () => {
  const saved = JSON.stringify({ failures: 4, nextAttemptAt: 1_000_000 + 30 * 60_000 });
  const { client, tracker, config } = createFailingTracker({ saved });

  await assert.rejects(() => tracker.start(config, { manual: true }));
  assert.equal(client.calls.login, 1);
  tracker.stop();
});

test('a saved retry state too old, unreadable or far ahead is not trusted', async () => {
  const old = createFailingTracker({
    saved: JSON.stringify({ failures: 5, nextAttemptAt: 1_000_000 }),
    startTime: 1_000_000 + 25 * 60 * 60_000,
  });
  await assert.rejects(() => old.tracker.start(old.config));
  assert.equal(old.client.calls.login, 1, 'a day later, it is a new outage');
  assert.equal(old.timers.scheduled.at(-1).delay, 60_000);
  old.tracker.stop();

  const broken = createFailingTracker({ saved: 'not json' });
  await assert.rejects(() => broken.tracker.start(broken.config));
  assert.equal(broken.client.calls.login, 1);
  broken.tracker.stop();

  // A clock that went back must not leave the integration asleep for days.
  const ahead = createFailingTracker({
    saved: JSON.stringify({ failures: 6, nextAttemptAt: 1_000_000 + 10 * 24 * 60 * 60_000 }),
  });
  await assert.rejects(() => ahead.tracker.start(ahead.config));
  assert.equal(ahead.client.calls.login ?? 0, 0);
  assert.equal(ahead.tracker.startRetryMinutes, 120);
  ahead.tracker.stop();
});

test('forgetting the session erases a retry state not read yet', async () => {
  const saved = JSON.stringify({ failures: 3, nextAttemptAt: 1_000_000 + 30 * 60_000 });
  const { gladys, client, tracker, config } = createFailingTracker({ saved });
  tracker.updateConfig(config);

  await tracker.forgetSession();
  assert.deepEqual(gladys.configs.at(-1), { signin_retry: '' });

  // The new credentials are tried at once, from the first delay.
  await assert.rejects(() => tracker.start(config));
  assert.equal(client.calls.login, 1);
  tracker.stop();
});
