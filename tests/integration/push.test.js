const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const request = require('supertest');
const { startTestMongo } = require('../helpers/mongo');
const { testAuthEnv } = require('../helpers/authConfig');
const { loadConfig } = require('../../src/config/env');
const { createDatabase } = require('../../src/config/database');
const { createLogger } = require('../../src/config/logger');
const { createApp } = require('../../src/app');
const { initializePasswords, hashPassword } = require('../../src/modules/auth/password');
const { digest } = require('../../src/modules/phoneOtp/otp.provider');
const { createFcmSender } = require('../../src/modules/push/push.sender');
const { createDailyPush, ownerSummary, memberReminder } = require('../../src/modules/push/push.daily');

let isolated, database, config, models, app, passwordHash, gym, owner, sent, deadTokens, failSends;
const password = randomBytes(24).toString('base64url');
const delivery = { configured: true, async sendRecovery() {}, async sendChanged() {}, async sendVerification() {} };
const otp = {
  name: 'fake',
  async send() { return { codeDigest: digest('246810') }; },
  async verify(_phoneKey, code, record) { return record.codeDigest === digest(code); },
};
// Records every push instead of calling Firebase.
const sender = {
  name: 'fake',
  async send(tokens, message) {
    if (failSends) throw new Error('firebase down: secret-token-value');
    sent.push({ tokens: [...tokens], ...message });
    return tokens.filter((token) => deadTokens.has(token));
  },
};
const token = (n) => `device-token-${n}-${'x'.repeat(30)}`;

before(async () => {
  await initializePasswords(); passwordHash = await hashPassword(password);
  isolated = await startTestMongo({ replicaSet: true });
  config = loadConfig({ ...testAuthEnv, NODE_ENV: 'test', LOG_LEVEL: 'silent', MONGO_URI: isolated.uri });
  database = createDatabase({ logger: createLogger(config) });
  await database.connect(config);
  createApp({ config, database, recoveryDelivery: delivery, otpProvider: otp, pushSender: sender }); models = database.connection.models;
  await Promise.all(Object.values(models).map((model) => model.createIndexes()));
});
after(async () => {
  try { if (database) await database.disconnect(); } finally { if (isolated) await isolated.stop(); }
});
beforeEach(async () => {
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
  sent = []; deadTokens = new Set(); failSends = false;
  app = createApp({ config, database, recoveryDelivery: delivery, otpProvider: otp, pushSender: sender });
  gym = await models.Gym.create({ name: 'Iron Den', nameKey: 'iron den', status: 'active', settings: { timezone: 'Asia/Kolkata' } });
  owner = await models.UserAccount.create({ email: 'owner@example.com', passwordHash, status: 'active' });
  await models.GymAccess.create({ userId: owner._id, gymId: gym._id, role: 'admin', status: 'active' });
});

const post = (path, body, bearer) => {
  const pending = request(app).post(path);
  if (bearer) pending.set('Authorization', `Bearer ${bearer}`);
  return pending.send(body ?? {});
};
const get = (path, bearer) => request(app).get(path).set('Authorization', `Bearer ${bearer}`);
const ownerToken = async () => (await post('/api/v1/auth/login', { email: 'owner@example.com', password, client: 'mobile' })).body.data.accessToken;
async function phoneAccount(phone, displayName = 'Asha Verma') {
  assert.equal((await post('/api/v1/auth/otp/request', { phone })).status, 200);
  const verified = (await post('/api/v1/auth/otp/verify', { phone, code: '246810' })).body.data;
  assert.equal(verified.status, 'new_account');
  const registered = await post('/api/v1/auth/phone/register-account', { signupToken: verified.signupToken, displayName, password });
  assert.equal(registered.status, 200);
  return registered.body.data;
}
// Pushes caused by a request are sent after it answers.
async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
}

test('a phone registers for pushes; a token moves with sign-in and is removed at sign-out', async () => {
  const bearer = await ownerToken();
  assert.equal((await post('/api/v1/account/push-devices', { token: token(1), platform: 'android' }, bearer)).status, 200);
  assert.equal((await post('/api/v1/account/push-devices', { token: token(1), platform: 'android' }, bearer)).status, 200);
  assert.equal(await models.PushDevice.countDocuments(), 1);
  const someone = await phoneAccount('9123456780');
  await post('/api/v1/account/push-devices', { token: token(1), platform: 'android' }, someone.accessToken);
  assert.equal(String((await models.PushDevice.findOne()).userId), someone.user.id, 'the phone now belongs to who signed in');
  assert.equal((await post('/api/v1/account/push-devices', { token: 'bad token!', platform: 'android' }, bearer)).body.error.code, 'VALIDATION_ERROR');
  assert.equal((await post('/api/v1/account/push-devices', { token: token(2), platform: 'android' })).status, 401);
  await post('/api/v1/account/push-devices/remove', { token: token(1) }, someone.accessToken);
  assert.equal(await models.PushDevice.countDocuments(), 0);
});

test('owners hear about join requests; the asker hears the answer', async () => {
  const bearer = await ownerToken();
  await post('/api/v1/account/push-devices', { token: token(1), platform: 'android' }, bearer);
  const { joinCode } = (await get(`/api/v1/gyms/${gym._id}/join-code`, bearer)).body.data;
  const person = await phoneAccount('9123456780');
  await post('/api/v1/account/push-devices', { token: token(2), platform: 'android' }, person.accessToken);
  await post('/api/v1/join-requests', { gymCode: joinCode, role: 'member', name: 'Asha Verma' }, person.accessToken);
  await settle();
  assert.deepEqual(sent.map((push) => [push.tokens, push.body, push.data.route]),
    [[[token(1)], 'Asha Verma wants to join as a member', '/home/more/join-requests']]);
  const [pending] = (await get(`/api/v1/gyms/${gym._id}/join-requests`, bearer)).body.data;
  await post(`/api/v1/gyms/${gym._id}/join-requests/${pending.id}/approve`, {}, bearer);
  await settle();
  assert.deepEqual(sent.at(-1).tokens, [token(2)]);
  assert.match(sent.at(-1).body, /You are in/);
  assert.equal(sent.at(-1).title, 'Iron Den');
});

test('a declined asker sees the reason; dead tokens are forgotten; a Firebase failure never fails the request', async () => {
  const bearer = await ownerToken();
  const { joinCode } = (await get(`/api/v1/gyms/${gym._id}/join-code`, bearer)).body.data;
  const person = await phoneAccount('9123456780');
  await post('/api/v1/account/push-devices', { token: token(2), platform: 'android' }, person.accessToken);
  await post('/api/v1/join-requests', { gymCode: joinCode, role: 'member', name: 'Asha' }, person.accessToken);
  const [pending] = (await get(`/api/v1/gyms/${gym._id}/join-requests`, bearer)).body.data;
  deadTokens.add(token(2));
  await post(`/api/v1/gyms/${gym._id}/join-requests/${pending.id}/reject`, { reason: 'Gym is full' }, bearer);
  await settle();
  assert.equal(sent.at(-1).body, 'Your request to join was not accepted: Gym is full');
  assert.equal(await models.PushDevice.countDocuments({ token: token(2) }), 0, 'Firebase said the token is dead');

  failSends = true;
  await post('/api/v1/account/push-devices', { token: token(1), platform: 'android' }, bearer);
  const again = await post('/api/v1/join-requests', { gymCode: joinCode, role: 'member', name: 'Asha' }, person.accessToken);
  assert.equal(again.status, 201);
});

test('the owner summary and member reminders read like a person wrote them', () => {
  assert.equal(ownerSummary([]), null);
  assert.equal(ownerSummary([
    { kind: 'expiring' }, { kind: 'expiring' }, { kind: 'dues', amountPaise: 150000 }, { kind: 'dues', amountPaise: 490000 },
    { kind: 'join' }, { kind: 'claim' }, { kind: 'inactive' },
  ]), '2 memberships end soon · ₹6,400 to collect · 1 join request · 1 UPI payment to check');
  assert.equal(memberReminder({ kind: 'expiring', daysLeft: 3, planName: 'Monthly' }),
    'Your Monthly membership ends in 3 days. Renew at the front desk to keep training.');
  assert.match(memberReminder({ kind: 'expiring', daysLeft: 1, planName: 'Monthly' }), /ends today/);
  assert.match(memberReminder({ kind: 'expired', daysSinceExpiry: 0, planName: 'Monthly' }), /has ended/);
  assert.equal(memberReminder({ kind: 'expiring', daysLeft: 2, planName: 'Monthly' }), null);
  assert.equal(memberReminder({ kind: 'expired', daysSinceExpiry: 2, planName: 'Monthly' }), null);
});

test('the daily summary goes once, from 9 AM gym time, only to the gym\'s owners', async () => {
  const bearer = await ownerToken();
  await post('/api/v1/account/push-devices', { token: token(1), platform: 'android' }, bearer);
  const person = await phoneAccount('9123456780');
  await models.JoinRequest.create({ gymId: gym._id, userId: person.user.id, role: 'member', name: 'Asha', phone: '+919123456780' });
  const notificationService = require('../../src/modules/notifications/notification.service').createNotificationService({
    overviewService: { rowsForGym: async () => ({ calendar: { label: '2026-11-30', day: new Date('2026-11-30T00:00:00Z') }, rows: [] }) },
    Lead: models.Lead, PaymentClaim: models.PaymentClaim, MemberProfile: models.MemberProfile,
    JoinRequest: models.JoinRequest, NotificationSeen: models.NotificationSeen });
  const daily = (at) => createDailyPush({ ...models, notificationService, pushService: app.locals.pushService, clock: () => at });
  // 8:00 AM in Kolkata is 02:30 UTC: too early.
  assert.equal(await daily(new Date('2026-11-30T02:30:00Z')).runDue(), 0);
  assert.equal(sent.length, 0);
  // 10:00 AM in Kolkata.
  assert.equal(await daily(new Date('2026-11-30T04:30:00Z')).runDue(), 1);
  assert.deepEqual(sent.map((push) => [push.title, push.body, push.tokens]), [['Today at Iron Den', '1 join request', [token(1)]]]);
  // Later the same day, or after a restart: nothing more.
  assert.equal(await daily(new Date('2026-11-30T12:30:00Z')).runDue(), 0);
  assert.equal(sent.length, 1);
  // The next gym-local day sends again.
  assert.equal(await daily(new Date('2026-12-01T04:30:00Z')).runDue(), 1);
});

test('Firebase is used with the service account file and reports dead tokens', async () => {
  const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'push-')), 'firebase.json');
  fs.writeFileSync(file, JSON.stringify({ project_id: 'demo', client_email: 'x@demo.iam.gserviceaccount.com', private_key: 'k' }));
  const calls = [];
  // Shaped like firebase-admin 14's modular API ('firebase-admin/app' and '/messaging').
  const apps = [];
  const firebaseApp = {
    getApps: () => apps,
    cert: (json) => ({ project: json.project_id }),
    initializeApp(options, name) { calls.push(['init', options.credential.project, name]); const app = { name }; apps.push(app); return app; },
  };
  const firebaseMessaging = { getMessaging: () => ({ async sendEachForMulticast(message) {
    calls.push(['send', message.fids.length, message.android.notification.channelId]);
    return { successCount: 1, failureCount: 1, responses: [{ success: true }, { success: false, error: { code: 'messaging/registration-token-not-registered' } }] };
  } }) };
  const fcm = createFcmSender({ credentialsFile: file, firebaseApp, firebaseMessaging });
  assert.deepEqual(await fcm.send([token(1), token(2)], { title: 'T', body: 'B' }),
    { dead: [token(2)], sent: 1, failed: 1, codes: ['messaging/registration-token-not-registered'] });
  assert.deepEqual(calls, [['init', 'demo', 'muscledesk'], ['send', 2, 'muscledesk_alerts']]);
  // The real library has exactly the functions the sender calls.
  const real = { app: require('firebase-admin/app'), messaging: require('firebase-admin/messaging') };
  for (const name of ['getApps', 'initializeApp', 'cert']) assert.equal(typeof real.app[name], 'function', name);
  assert.equal(typeof real.messaging.getMessaging, 'function');
  assert.equal(typeof real.messaging.Messaging.prototype.sendEachForMulticast, 'function');
});

test('settings: Firebase pushes need the credentials file path', () => {
  const base = { ...testAuthEnv, MONGO_URI: isolated.uri };
  assert.throws(() => loadConfig({ ...base, PUSH_PROVIDER: 'fcm' }), /FIREBASE_CREDENTIALS_FILE/);
  assert.throws(() => loadConfig({ ...base, PUSH_PROVIDER: 'fcm', FIREBASE_CREDENTIALS_FILE: 'relative.json' }), /FIREBASE_CREDENTIALS_FILE/);
  assert.equal(loadConfig({ ...base, PUSH_PROVIDER: 'fcm', FIREBASE_CREDENTIALS_FILE: '/etc/muscledesk/firebase-admin.json' }).push.provider, 'fcm');
});

test('a test notification goes only to the signed-in account\'s phones', async () => {
  const bearer = await ownerToken();
  assert.deepEqual((await post('/api/v1/account/push-devices/test', {}, bearer)).body.data,
    { sent: 0, phones: 0, failed: 0, codes: [] });
  await post('/api/v1/account/push-devices', { token: token(1), platform: 'android' }, bearer);
  const someone = await phoneAccount('9123456780');
  await post('/api/v1/account/push-devices', { token: token(2), platform: 'android' }, someone.accessToken);
  assert.deepEqual((await post('/api/v1/account/push-devices/test', {}, bearer)).body.data,
    { sent: 1, phones: 1, failed: 0, codes: [] });
  failSends = true;
  const broken = (await post('/api/v1/account/push-devices/test', {}, bearer)).body.data;
  assert.equal(broken.phones, 1); assert.equal(broken.sent, 0); assert.deepEqual(broken.codes, ['Error']);
  failSends = false;
  assert.deepEqual(sent.at(-1).tokens, [token(1)]);
  assert.equal(sent.at(-1).body, 'Notifications are working on this phone.');
  app = createApp({ config, database, recoveryDelivery: delivery, otpProvider: otp, pushSender: null });
  const off = await post('/api/v1/account/push-devices/test', {}, bearer);
  assert.equal(off.status, 503); assert.equal(off.body.error.code, 'PUSH_UNAVAILABLE');
});
