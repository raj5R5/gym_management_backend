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

let isolated, database, config, models, app, passwordHash, gym, plan;
const password = randomBytes(24).toString('base64url');
const delivery = { configured: true, async sendRecovery() {}, async sendChanged() {}, async sendVerification() {} };
const otp = {
  name: 'fake',
  async send() { return { codeDigest: digest('246810') }; },
  async verify(_phoneKey, code, record) { return record.codeDigest === digest(code); },
};
const utcDay = (offset = 0) => { const value = new Date(); value.setUTCHours(0, 0, 0, 0); value.setUTCDate(value.getUTCDate() + offset); return value; };

before(async () => {
  await initializePasswords(); passwordHash = await hashPassword(password);
  isolated = await startTestMongo({ replicaSet: true });
  config = loadConfig({ ...testAuthEnv, NODE_ENV: 'test', LOG_LEVEL: 'silent', MONGO_URI: isolated.uri });
  database = createDatabase({ logger: createLogger(config) });
  await database.connect(config);
  createApp({ config, database, recoveryDelivery: delivery, otpProvider: otp, pushSender: null }); models = database.connection.models;
  await Promise.all(Object.values(models).map((model) => model.createIndexes()));
});
after(async () => {
  try { if (database) await database.disconnect(); } finally { if (isolated) await isolated.stop(); }
});
beforeEach(async () => {
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
  app = createApp({ config, database, recoveryDelivery: delivery, otpProvider: otp, pushSender: null });
  gym = await models.Gym.create({ name: 'Iron Den', nameKey: 'iron den', status: 'active' });
  const owner = await models.UserAccount.create({ email: 'owner@example.com', passwordHash, status: 'active' });
  await models.GymAccess.create({ userId: owner._id, gymId: gym._id, role: 'admin', status: 'active' });
  plan = await models.MembershipPlan.create({ gymId: gym._id, name: 'Monthly', normalizedName: 'monthly', durationDays: 30, price: 150000 });
});

const post = (path, body, bearer) => {
  const pending = request(app).post(path);
  if (bearer) pending.set('Authorization', `Bearer ${bearer}`);
  return pending.send(body ?? {});
};
const get = (path, bearer) => request(app).get(path).set('Authorization', `Bearer ${bearer}`);
const ownerToken = async () => (await post('/api/v1/auth/login', { email: 'owner@example.com', password, client: 'mobile' })).body.data.accessToken;
async function phoneAccount(phone) {
  assert.equal((await post('/api/v1/auth/otp/request', { phone })).status, 200);
  const verified = (await post('/api/v1/auth/otp/verify', { phone, code: '246810' })).body.data;
  assert.equal(verified.status, 'new_account');
  const registered = await post('/api/v1/auth/phone/register-account', { signupToken: verified.signupToken, displayName: 'Ravi', password });
  assert.equal(registered.status, 200);
  return registered.body.data;
}
/** A member with an active plan, linked to a phone account that has signed in. */
async function memberWithApp({ phone = '9876543210', startOffset = -5, days = 30 } = {}) {
  const profile = await models.MemberProfile.create({ gymId: gym._id, memberCode: 'M0001', firstName: 'Ravi',
    phone, phoneKey: phone, status: 'active' });
  await models.MemberSubscription.create({ gymId: gym._id, memberId: profile._id, membershipPlanId: plan._id,
    startDate: utcDay(startOffset), endDate: utcDay(startOffset + days), durationDaysSnapshot: days,
    pricePaiseSnapshot: 150000, planNameSnapshot: 'Monthly', status: 'active' });
  const account = await phoneAccount(phone);
  return { profile, token: account.accessToken };
}
async function gymQr(bearer) {
  const data = (await get(`/api/v1/gyms/${gym._id}/check-in-qr`, bearer)).body.data;
  return { ...data, code: data.qr.replace('muscledesk://gym/', '') };
}
const scan = (code, bearer) => post('/api/v1/me/check-in', { code }, bearer);
// Moves the latest check-in back in time (visits are append-only through the app).
async function hoursAgo(profile, hours) {
  const at = new Date(Date.now() - hours * 3600 * 1000);
  await models.MemberProfile.collection.updateOne({ _id: profile._id }, { $set: { lastCheckInAt: at } });
  await models.MemberVisit.collection.updateMany({ memberId: profile._id }, { $set: { checkedInAt: at } });
}

test('the owner gets one QR for the gym and can replace it', async () => {
  const bearer = await ownerToken();
  const first = await gymQr(bearer);
  assert.match(first.qr, /^muscledesk:\/\/gym\/[A-Za-z0-9_-]{32}$/);
  assert.equal(first.gymName, 'Iron Den');
  assert.equal((await gymQr(bearer)).qr, first.qr, 'the same QR every time');
  const reset = (await post(`/api/v1/gyms/${gym._id}/check-in-qr/reset`, {}, bearer)).body.data;
  assert.notEqual(reset.qr, first.qr);
  const { token } = await memberWithApp();
  assert.equal((await scan(first.code, token)).body.error.code, 'GYM_QR_NOT_RECOGNISED', 'an old printed QR stops working');
  assert.equal((await scan(reset.qr.replace('muscledesk://gym/', ''), token)).status, 201);
});

test('a member scans the gym QR to check in, then waits 6 hours to check in again', async () => {
  const bearer = await ownerToken();
  const { code } = await gymQr(bearer);
  const { profile, token } = await memberWithApp();
  const first = await scan(code, token);
  assert.equal(first.status, 201, JSON.stringify(first.body));
  assert.equal(first.body.data.visit.method, 'qr');
  assert.equal(first.body.data.gymName, 'Iron Den');
  const soon = await scan(code, token);
  assert.equal(soon.status, 429); assert.equal(soon.body.error.code, 'CHECK_IN_TOO_SOON');
  assert.ok(new Date(soon.body.error.details.nextCheckInAt) > new Date());
  await hoursAgo(profile, 5);
  assert.equal((await scan(code, token)).status, 429, 'five hours is not enough');
  await hoursAgo(profile, 7);
  assert.equal((await scan(code, token)).status, 201, 'a second visit after 6 hours counts');
  assert.equal(await models.MemberVisit.countDocuments({ memberId: profile._id }), 2);
  // The owner sees it in today's list.
  const today = (await get(`/api/v1/gyms/${gym._id}/visits/today`, bearer)).body.data;
  assert.equal(today.total, 2);
});

test('quick double scans record one visit', async () => {
  const { code } = await gymQr(await ownerToken());
  const { profile, token } = await memberWithApp();
  const results = await Promise.all([1, 2, 3, 4].map(() => scan(code, token)));
  assert.deepEqual(results.map((result) => result.status).sort(), [201, 429, 429, 429]);
  assert.equal(await models.MemberVisit.countDocuments({ memberId: profile._id }), 1);
});

test('expired plans, other people and unknown codes cannot check in', async () => {
  const bearer = await ownerToken();
  const { code } = await gymQr(bearer);
  const expired = await memberWithApp({ startOffset: -40, days: 30 });
  const refused = await scan(code, expired.token);
  assert.equal(refused.body.error.code, 'MEMBERSHIP_NOT_ACTIVE');
  assert.equal(await models.MemberProfile.countDocuments({ lastCheckInAt: { $exists: true } }), 0, 'no 6-hour slot used up');
  const stranger = await phoneAccount('9000000009');
  assert.equal((await scan(code, stranger.accessToken)).body.error.code, 'NOT_A_MEMBER_HERE');
  await models.GymAccess.create({ userId: stranger.user.id, gymId: gym._id, role: 'trainer', status: 'active' });
  const signedIn = await post('/api/v1/auth/login', { phone: '9000000009', password });
  assert.equal(signedIn.status, 200);
  assert.equal((await scan(code, signedIn.body.data.accessToken)).body.error.code, 'NOT_A_MEMBER_HERE');
  assert.equal((await scan('x'.repeat(32), expired.token)).body.error.code, 'GYM_QR_NOT_RECOGNISED');
  assert.equal((await scan('short', expired.token)).body.error.code, 'VALIDATION_ERROR');
  assert.equal((await scan(code)).status, 401);
});

test('the owner checks a member in by hand once per 6 hours too', async () => {
  const bearer = await ownerToken();
  const { profile } = await memberWithApp();
  const first = await post(`/api/v1/gyms/${gym._id}/visits`, { memberId: String(profile._id) }, bearer);
  assert.equal(first.status, 201);
  const again = await post(`/api/v1/gyms/${gym._id}/visits`, { memberId: String(profile._id) }, bearer);
  assert.equal(again.status, 200); assert.equal(again.body.data.alreadyCheckedIn, true);
  assert.equal(again.body.data.visit.id, first.body.data.visit.id);
  const { code } = await gymQr(bearer);
  // The member already has an account: they log in with phone and password.
  const { token } = { token: (await post('/api/v1/auth/login', { phone: '9876543210', password })).body.data.accessToken };
  assert.equal((await scan(code, token)).body.error.code, 'CHECK_IN_TOO_SOON', 'the 6 hours count from any check-in');
});

test('a scan shows on the member home calendar with the next allowed time', async () => {
  const bearer = await ownerToken();
  const { code } = await gymQr(bearer);
  const { token } = await memberWithApp();
  await scan(code, token);
  const home = (await get(`/api/v1/me/gyms/${gym._id}/home`, token)).body.data;
  assert.equal(home.visits.visitedToday, true);
  assert.equal(home.visits.calendarDays.length, 1);
  assert.ok(new Date(home.visits.nextCheckInAt) - new Date(home.visits.lastCheckInAt) === 6 * 3600 * 1000);
});

test('someone not in the gym scans its QR to find the gym and its join code', async () => {
  const { code } = await gymQr(await ownerToken());
  const person = await phoneAccount('9123456780');
  const found = (await get(`/api/v1/join-requests/qr?code=${code}`, person.accessToken)).body.data;
  assert.equal(found.gymName, 'Iron Den');
  assert.match(found.joinCode, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal((await get(`/api/v1/join-requests/qr?code=${'y'.repeat(32)}`, person.accessToken)).body.error.code, 'GYM_QR_NOT_RECOGNISED');
});

test('after the owner lets an expired member in, a rescan says already checked in', async () => {
  const bearer = await ownerToken();
  const { profile } = await memberWithApp({ startOffset: -40, days: 30 });
  const visits = `/api/v1/gyms/${gym._id}/visits`;
  assert.equal((await post(visits, { memberId: String(profile._id) }, bearer)).body.error.code, 'MEMBERSHIP_NOT_ACTIVE');
  const admitted = await post(visits, { memberId: String(profile._id), override: true }, bearer);
  assert.equal(admitted.status, 201);
  const again = await post(visits, { memberId: String(profile._id) }, bearer);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.alreadyCheckedIn, true);
  assert.equal(again.body.data.visit.id, admitted.body.data.visit.id);
});

test('scan limits count per account, so a gym sharing one Wi-Fi is not blocked', async () => {
  const { code } = await gymQr(await ownerToken());
  const { token } = await memberWithApp();
  const codes = [];
  for (let i = 0; i < 11; i += 1) codes.push((await scan(code, token)).body.error?.code ?? 'OK');
  assert.deepEqual(codes, ['OK', ...Array(9).fill('CHECK_IN_TOO_SOON'), 'RATE_LIMITED']);
  // A second member on the same network still checks in.
  const other = await models.MemberProfile.create({ gymId: gym._id, memberCode: 'M0002', firstName: 'Asha',
    phone: '9123456789', phoneKey: '9123456789', status: 'active' });
  await models.MemberSubscription.create({ gymId: gym._id, memberId: other._id, membershipPlanId: plan._id,
    startDate: utcDay(-5), endDate: utcDay(25), durationDaysSnapshot: 30, pricePaiseSnapshot: 150000,
    planNameSnapshot: 'Monthly', status: 'active' });
  const second = await phoneAccount('9123456789');
  assert.equal((await scan(code, second.accessToken)).status, 201);
});

test('home reports the latest check-in by time, not by gym-local day', async () => {
  const { profile, token } = await memberWithApp();
  const hour = 3600 * 1000;
  const later = new Date(Date.now() - hour);
  // After a time zone move west, the later scan can fall on an earlier local day.
  await models.MemberVisit.collection.insertMany([
    { gymId: gym._id, memberId: profile._id, recordedByUserId: profile._id, visitDate: utcDay(0),
      checkedInAt: new Date(Date.now() - 10 * hour), method: 'qr', membershipState: 'active', override: false },
    { gymId: gym._id, memberId: profile._id, recordedByUserId: profile._id, visitDate: utcDay(-1),
      checkedInAt: later, method: 'qr', membershipState: 'active', override: false },
  ]);
  const home = (await get(`/api/v1/me/gyms/${gym._id}/home`, token)).body.data;
  assert.equal(home.visits.lastCheckInAt, later.toISOString());
});
