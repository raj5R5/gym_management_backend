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
const { backfillLinkedPhoneVerification } = require('../../src/modules/members/member.migrations');

let isolated, database, config, models, app, passwordHash, gym, owner;
const password = randomBytes(24).toString('base64url');
const delivery = { configured: true, async sendRecovery() {}, async sendChanged() {}, async sendVerification() {} };
// No real SMS: the right code is always 246810.
const provider = {
  name: 'fake',
  async send() { return { codeDigest: digest('246810') }; },
  async verify(_phoneKey, code, record) { return record.codeDigest === digest(code); },
};

before(async () => {
  await initializePasswords(); passwordHash = await hashPassword(password);
  isolated = await startTestMongo({ replicaSet: true });
  config = loadConfig({ ...testAuthEnv, NODE_ENV: 'test', LOG_LEVEL: 'silent', MONGO_URI: isolated.uri });
  database = createDatabase({ logger: createLogger(config) });
  await database.connect(config);
  createApp({ config, database, recoveryDelivery: delivery, otpProvider: provider }); models = database.connection.models;
  await Promise.all(Object.values(models).map((model) => model.createIndexes()));
});
after(async () => {
  try { if (database) await database.disconnect(); } finally { if (isolated) await isolated.stop(); }
});
beforeEach(async () => {
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
  app = createApp({ config, database, recoveryDelivery: delivery, otpProvider: provider });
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
const member = (overrides = {}) => models.MemberProfile.create({ gymId: gym._id, memberCode: 'M0001', firstName: 'Ravi',
  lastName: 'Kumar', phone: '+91 98765 43210', phoneKey: '9876543210', status: 'active', ...overrides });

async function phoneLogin(phone) {
  const response = await post('/api/v1/auth/login', { phone, password });
  assert.equal(response.status, 200);
  return response.body.data;
}

/** Verifies a new phone by SMS and creates the member/trainer account. */
async function phoneSignup(phone, displayName = 'Ravi Kumar') {
  assert.equal((await post('/api/v1/auth/otp/request', { phone })).status, 200);
  const verified = (await post('/api/v1/auth/otp/verify', { phone, code: '246810' })).body.data;
  assert.equal(verified.status, 'new_account');
  const created = await post('/api/v1/auth/phone/register-account', { signupToken: verified.signupToken, displayName, password });
  assert.equal(created.status, 200);
  return created.body.data;
}
const roles = (identity) => identity.gymAccess.map((access) => `${access.gymId}:${access.role}`);

test('a member the gym added is linked the moment they sign up with that phone', async () => {
  const record = await member();
  const data = await phoneSignup('9876543210');
  assert.deepEqual(data.linked, [{ gymId: String(gym._id), gymName: 'Iron Den', role: 'member' }]);
  assert.deepEqual(roles(data), [`${gym._id}:member`]);
  const linkedRecord = await models.MemberProfile.findById(record._id);
  assert.equal(String(linkedRecord.userId), data.user.id);
  // The member proved this number by SMS, so the owner no longer sees "Verify phone".
  assert.ok(linkedRecord.phoneVerifiedAt instanceof Date);
  // The member app reads its own home straight away.
  assert.equal((await get(`/api/v1/me/gyms/${gym._id}/home`, data.accessToken)).status, 200);
});

test('a record added later links at the next phone sign-in, and a trainer record too', async () => {
  const first = await phoneSignup('9876543210');
  assert.deepEqual(first.linked, []); assert.deepEqual(first.gymAccess, []);
  const other = await models.Gym.create({ name: 'Second Gym', nameKey: 'second gym', status: 'active' });
  await member();
  await models.TrainerProfile.create({ gymId: other._id, trainerCode: 'T1', firstName: 'Ravi', lastName: 'K',
    phone: '98765-43210', status: 'active' });
  const again = await phoneLogin('9876543210');
  assert.deepEqual(roles(again).sort(), [`${gym._id}:member`, `${other._id}:trainer`].sort());
});

test('a record already linked to someone else, an inactive one, or an under-18 member is never taken', async () => {
  const someone = await models.UserAccount.create({ email: 'x@example.com', status: 'active' });
  await member({ userId: someone._id });
  const other = await models.Gym.create({ name: 'Kids Gym', nameKey: 'kids gym', status: 'active' });
  await member({ gymId: other._id, dateOfBirth: new Date(Date.UTC(new Date().getUTCFullYear() - 12, 0, 1)) });
  const third = await models.Gym.create({ name: 'Old Gym', nameKey: 'old gym', status: 'active' });
  await member({ gymId: third._id, status: 'inactive' });
  const data = await phoneSignup('9876543210');
  assert.deepEqual(data.linked, []); assert.deepEqual(data.gymAccess, []);
});

test('the owner shares a gym code; a stranger asks to join and the owner approves', async () => {
  const bearer = await ownerToken();
  const code = (await get(`/api/v1/gyms/${gym._id}/join-code`, bearer)).body.data;
  assert.match(code.joinCode, /^[A-HJ-NP-Z2-9]{6}$/);
  assert.equal((await get(`/api/v1/gyms/${gym._id}/join-code`, bearer)).body.data.joinCode, code.joinCode, 'the code stays the same');

  const person = await phoneSignup('9123456780', 'Asha Verma');
  const looked = await request(app).get(`/api/v1/join-requests/lookup?code=${code.joinCode.toLowerCase()}`)
    .set('Authorization', `Bearer ${person.accessToken}`);
  assert.deepEqual(looked.body.data, { gymName: 'Iron Den' });
  const asked = await post('/api/v1/join-requests', { gymCode: code.joinCode, role: 'member', name: 'Asha Verma' }, person.accessToken);
  assert.equal(asked.status, 201); assert.equal(asked.body.data.status, 'pending');
  const twice = await post('/api/v1/join-requests', { gymCode: code.joinCode, role: 'member', name: 'Asha' }, person.accessToken);
  assert.equal(twice.body.error.code, 'JOIN_REQUEST_PENDING');

  const feed = (await get(`/api/v1/gyms/${gym._id}/notifications`, bearer)).body.data;
  assert.ok(feed.data.some((item) => item.kind === 'join' && item.title === 'Asha Verma wants to join as a member'));
  const pending = (await get(`/api/v1/gyms/${gym._id}/join-requests`, bearer)).body.data;
  assert.equal(pending.length, 1); assert.equal(pending[0].phone, '+919123456780');

  const approved = await post(`/api/v1/gyms/${gym._id}/join-requests/${pending[0].id}/approve`, {}, bearer);
  assert.equal(approved.status, 200, JSON.stringify(approved.body)); assert.equal(approved.body.data.status, 'approved');
  const created = await models.MemberProfile.findById(approved.body.data.memberId).lean();
  assert.equal(created.firstName, 'Asha'); assert.equal(created.lastName, 'Verma'); assert.equal(created.memberCode, 'M0001');
  assert.ok(created.phoneVerifiedAt, 'the phone was proven by the joiner');
  const me = (await get('/api/v1/auth/me', person.accessToken)).body.data;
  assert.deepEqual(roles(me), [`${gym._id}:member`]);
  assert.equal((await get('/api/v1/join-requests', person.accessToken)).body.data[0].status, 'approved');
  assert.equal((await get(`/api/v1/gyms/${gym._id}/join-requests`, bearer)).body.data.length, 0);
});

test('a request for a number the gym already added just links it', async () => {
  const bearer = await ownerToken();
  const { joinCode } = (await get(`/api/v1/gyms/${gym._id}/join-code`, bearer)).body.data;
  const person = await phoneSignup('9123456780');
  const record = await member({ phone: '9123456780', phoneKey: '9123456780' });
  const asked = await post('/api/v1/join-requests', { gymCode: joinCode, role: 'member', name: 'Ravi' }, person.accessToken);
  assert.equal(asked.body.data.status, 'linked');
  assert.equal(String((await models.MemberProfile.findById(record._id)).userId), person.user.id);
  assert.equal(await models.JoinRequest.countDocuments(), 0);
});

test('a trainer request creates a trainer record; rejects and cancels close requests', async () => {
  const bearer = await ownerToken();
  const { joinCode } = (await get(`/api/v1/gyms/${gym._id}/join-code`, bearer)).body.data;
  const trainer = await phoneSignup('9000000001', 'Pat Singh');
  await post('/api/v1/join-requests', { gymCode: joinCode, role: 'trainer', name: 'Pat Singh' }, trainer.accessToken);
  const [pending] = (await get(`/api/v1/gyms/${gym._id}/join-requests`, bearer)).body.data;
  const approved = (await post(`/api/v1/gyms/${gym._id}/join-requests/${pending.id}/approve`, {}, bearer)).body.data;
  const profile = await models.TrainerProfile.findById(approved.trainerId).lean();
  assert.equal(profile.trainerCode, 'T0001'); assert.equal(String(profile.userId), trainer.user.id);
  assert.deepEqual(roles((await get('/api/v1/auth/me', trainer.accessToken)).body.data), [`${gym._id}:trainer`]);

  const rejected = await phoneSignup('9000000002', 'No Body');
  await post('/api/v1/join-requests', { gymCode: joinCode, role: 'member', name: 'No Body' }, rejected.accessToken);
  const [next] = (await get(`/api/v1/gyms/${gym._id}/join-requests`, bearer)).body.data;
  await post(`/api/v1/gyms/${gym._id}/join-requests/${next.id}/reject`, { reason: 'Not a member here' }, bearer);
  const mine = (await get('/api/v1/join-requests', rejected.accessToken)).body.data;
  assert.equal(mine[0].status, 'rejected'); assert.equal(mine[0].reason, 'Not a member here');
  // Rejected, they can ask again; and cancel.
  const again = await post('/api/v1/join-requests', { gymCode: joinCode, role: 'member', name: 'No Body' }, rejected.accessToken);
  assert.equal((await post(`/api/v1/join-requests/${again.body.data.request.id}/cancel`, {}, rejected.accessToken)).body.data.status, 'cancelled');
});

test('joining needs a verified phone, a real code, and not being in the gym already', async () => {
  const bearer = await ownerToken();
  const { joinCode } = (await get(`/api/v1/gyms/${gym._id}/join-code`, bearer)).body.data;
  const ask = (token, code = joinCode) => post('/api/v1/join-requests', { gymCode: code, role: 'member', name: 'X' }, token);
  assert.equal((await ask(bearer)).body.error.code, 'PHONE_NOT_VERIFIED');
  const person = await phoneSignup('9123456780');
  const wrong = joinCode === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
  assert.equal((await ask(person.accessToken, wrong)).body.error.code, 'GYM_CODE_NOT_FOUND');
  assert.equal((await ask(person.accessToken, 'abc')).body.error.code, 'VALIDATION_ERROR');
  await models.GymAccess.create({ userId: person.user.id, gymId: gym._id, role: 'member', status: 'active' });
  assert.equal((await ask(person.accessToken)).body.error.code, 'ALREADY_IN_GYM');
});

test('only the owner sees and decides join requests', async () => {
  const person = await phoneSignup('9123456780');
  await models.GymAccess.create({ userId: person.user.id, gymId: gym._id, role: 'trainer', status: 'active' });
  const token = (await phoneLogin('9123456780')).accessToken;
  assert.equal((await get(`/api/v1/gyms/${gym._id}/join-requests`, token)).status, 403);
  assert.equal((await get(`/api/v1/gyms/${gym._id}/join-code`, token)).status, 403);
});

test('the owner checks a member phone with an SMS code; a new number is not verified', async () => {
  const bearer = await ownerToken();
  const record = await member();
  const path = `/api/v1/gyms/${gym._id}/members/${record._id}/phone-verification`;
  assert.equal((await post(path, {}, bearer)).status, 200);
  assert.equal((await post(`${path}/confirm`, { code: '111111' }, bearer)).body.error.code, 'INVALID_OTP');
  assert.equal((await post(`${path}/confirm`, { code: '246810' }, bearer)).body.data.phoneVerified, true);
  const read = (await get(`/api/v1/gyms/${gym._id}/members/${record._id}`, bearer)).body.data;
  assert.equal(read.phoneVerified, true);
  const changed = await request(app).patch(`/api/v1/gyms/${gym._id}/members/${record._id}`)
    .set('Authorization', `Bearer ${bearer}`).send({ phone: '9000000009' });
  assert.equal(changed.body.data.phoneVerified, false);

  const landline = await member({ phone: '011 2345 6789', phoneKey: '1123456789' });
  const refused = await post(`/api/v1/gyms/${gym._id}/members/${landline._id}/phone-verification`, {}, bearer);
  assert.equal(refused.body.error.code, 'MEMBER_PHONE_NOT_MOBILE');
});

test('a phone verified while adding a member is marked verified when the member is saved', async () => {
  const bearer = await ownerToken();
  const checks = `/api/v1/gyms/${gym._id}/phone-checks`;
  assert.equal((await post(checks, { phone: '+91 98765 43210' }, bearer)).status, 200);
  assert.equal((await post(`${checks}/confirm`, { phone: '9876543210', code: '111111' }, bearer)).body.error.code, 'INVALID_OTP');
  assert.equal((await post(`${checks}/confirm`, { phone: '9876543210', code: '246810' }, bearer)).body.data.phoneVerified, true);
  const saved = await request(app).post(`/api/v1/gyms/${gym._id}/member-onboarding/complete`).set('Authorization', `Bearer ${bearer}`)
    .set('Idempotency-Key', randomBytes(16).toString('hex'))
    .send({ member: { firstName: 'Ravi', lastName: 'Kumar', phone: '98765 43210' } });
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  const record = await models.MemberProfile.findById(saved.body.data.member.id).lean();
  assert.ok(record.phoneVerifiedAt);
  // The check is used up: the next member with another number is not verified by it.
  assert.equal(await models.PhoneCheck.countDocuments(), 0);
  const other = await request(app).post(`/api/v1/gyms/${gym._id}/member-onboarding`).set('Authorization', `Bearer ${bearer}`)
    .send({ firstName: 'Asha', lastName: 'V', phone: '9123456780' });
  assert.equal(other.body.data.phoneVerified, false);
});

test('a check never verifies a number in another gym, after it expires, or a number already in the gym', async () => {
  const bearer = await ownerToken();
  const checks = `/api/v1/gyms/${gym._id}/phone-checks`;
  await post(checks, { phone: '9876543210' }, bearer);
  await post(`${checks}/confirm`, { phone: '9876543210', code: '246810' }, bearer);
  await models.PhoneCheck.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  const late = await request(app).post(`/api/v1/gyms/${gym._id}/member-onboarding`).set('Authorization', `Bearer ${bearer}`)
    .send({ firstName: 'Ravi', lastName: 'Kumar', phone: '9876543210' });
  assert.equal(late.body.data.phoneVerified, false);
  // Now the number belongs to a member: refused before any SMS.
  const taken = await post(checks, { phone: '9876543210' }, bearer);
  assert.equal(taken.body.error.code, 'DUPLICATE_MEMBER_PHONE');
  assert.equal(taken.body.error.details.name, 'Ravi Kumar');
  assert.equal((await post(checks, { phone: '011 2345 6789' }, bearer)).body.error.code, 'MEMBER_PHONE_NOT_MOBILE');
  const trainer = await phoneSignup('9000000001');
  await models.GymAccess.create({ userId: trainer.user.id, gymId: gym._id, role: 'trainer', status: 'active' });
  assert.equal((await post(checks, { phone: '9123456780' }, (await phoneLogin('9000000001')).accessToken)).status, 403);
});

test('names are shown without an empty or placeholder last name', () => {
  const { personName } = require('../../src/modules/members/member.name');
  assert.equal(personName({ firstName: 'Ravi' }), 'Ravi');
  assert.equal(personName({ firstName: 'Ravi', lastName: '.' }), 'Ravi');
  assert.equal(personName({ firstName: ' Ravi ', lastName: 'Kumar' }), 'Ravi Kumar');
});

test('members linked before verification was copied are repaired once at startup', async () => {
  const record = await member();
  const data = await phoneSignup('9876543210');
  // As an older link left it: linked, but the member record's phone not marked verified.
  await models.MemberProfile.collection.updateOne({ _id: record._id }, { $unset: { phoneVerifiedAt: '' } });
  const stranger = await models.MemberProfile.create({ gymId: gym._id, memberCode: 'M0099', firstName: 'Other',
    phone: '9000000099', phoneKey: '9000000099', status: 'active', userId: data.user.id });
  assert.equal(await backfillLinkedPhoneVerification(models.MemberProfile, models.UserAccount), 1);
  assert.ok((await models.MemberProfile.findById(record._id)).phoneVerifiedAt instanceof Date);
  // A record whose phone is not the account's verified phone stays unverified.
  assert.equal((await models.MemberProfile.findById(stranger._id)).phoneVerifiedAt, undefined);
});
