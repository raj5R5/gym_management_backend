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
const { createBlackSmsProvider, digest } = require('../../src/modules/phoneOtp/otp.provider');
const { indianMobileKey } = require('../../src/modules/phoneOtp/phone');
const { migrateIdentityIndexes } = require('../../src/config/identityIndexes');

let isolated, database, config, models, app, passwordHash, sends;
const password = randomBytes(24).toString('base64url');
const delivery = { configured: true, async sendRecovery() {}, async sendChanged() {}, async sendVerification() {} };
// Records every SMS; the right code is 246810.
const provider = {
  name: 'fake',
  async send(phoneKey) { sends.push(phoneKey); return { codeDigest: digest('246810') }; },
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
  sends = []; app = createApp({ config, database, recoveryDelivery: delivery, otpProvider: provider });
});

const post = (path, body, bearer) => {
  const pending = request(app).post(path);
  if (bearer) pending.set('Authorization', `Bearer ${bearer}`);
  return pending.send(body);
};
const ask = (phone) => post('/api/v1/auth/otp/request', { phone });
const verify = (phone, code = '246810') => post('/api/v1/auth/otp/verify', { phone, code });
const me = (bearer) => request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${bearer}`);
async function newOwner(phone = '9876543210', extra = {}) {
  assert.equal((await ask(phone)).status, 200);
  const verified = await verify(phone);
  assert.equal(verified.body.data.status, 'new_account');
  const created = await post('/api/v1/auth/phone/register-owner', { signupToken: verified.body.data.signupToken,
    ownerFullName: 'Ravi Kumar', gymName: 'Iron Den', ...extra });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body.data;
}

test('Indian mobiles are read however they are typed; other numbers are refused', () => {
  for (const typed of ['9876543210', '+91 98765 43210', '098765-43210', '919876543210', '(+91) 98765 43210']) {
    assert.equal(indianMobileKey(typed), '9876543210', typed);
  }
  for (const typed of ['12345', '5876543210', '+1 415 555 0100', '98765432101', 'abc9876543210', '']) {
    assert.equal(indianMobileKey(typed), null, typed);
  }
});

test('an owner signs up with only a phone and is signed in straight away', async () => {
  const data = await newOwner('+91 98765 43210');
  assert.equal(data.status, 'signed_in'); assert.ok(data.accessToken); assert.ok(data.refreshToken);
  assert.deepEqual(sends, ['9876543210']);
  const identity = (await me(data.accessToken)).body.data;
  assert.equal(identity.user.email, null); assert.equal(identity.user.phone, '+919876543210');
  assert.equal(identity.user.phoneVerified, true); assert.equal(identity.user.hasPassword, false);
  assert.equal(identity.gymAccess[0].role, 'admin');
  assert.equal(await models.Gym.countDocuments({ name: 'Iron Den' }), 1);
});

test('the sign-up ticket works once and a used phone cannot make a second account', async () => {
  await ask('9876543210'); const first = (await verify('9876543210')).body.data;
  const body = { signupToken: first.signupToken, ownerFullName: 'Ravi', gymName: 'Gym One' };
  assert.equal((await post('/api/v1/auth/phone/register-owner', body)).status, 200);
  const again = await post('/api/v1/auth/phone/register-owner', { ...body, gymName: 'Gym Two' });
  assert.equal(again.body.error.code, 'SIGNUP_TICKET_INVALID');
  assert.equal(await models.UserAccount.countDocuments(), 1);
});

test('a known phone signs in; the code works once', async () => {
  await newOwner();
  await models.PhoneOtp.updateMany({}, { $set: { lastSentAt: new Date(Date.now() - 61000) } });
  await ask('9876543210');
  const signedIn = await verify('98765 43210');
  assert.equal(signedIn.body.data.status, 'signed_in'); assert.ok(signedIn.body.data.accessToken);
  assert.equal((await verify('9876543210')).body.error.code, 'INVALID_OTP');
});

test('five wrong codes use up the code, even before the right one is tried', async () => {
  await ask('9876543210');
  for (let i = 0; i < 5; i += 1) assert.equal((await verify('9876543210', '111111')).body.error.code, 'INVALID_OTP');
  assert.equal((await verify('9876543210')).body.error.code, 'INVALID_OTP');
});

test('an expired code is refused', async () => {
  await ask('9876543210');
  await models.PhoneOtp.updateMany({}, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await verify('9876543210')).body.error.code, 'INVALID_OTP');
});

test('resends wait a minute and stop after five an hour, without sending extra SMS', async () => {
  await ask('9876543210');
  const soon = await ask('9876543210');
  assert.equal(soon.status, 429); assert.equal(soon.body.error.code, 'OTP_RESEND_TOO_SOON');
  assert.ok(soon.body.error.details.retryAfterSeconds > 0);
  for (let i = 0; i < 4; i += 1) {
    await models.PhoneOtp.updateMany({}, { $set: { lastSentAt: new Date(Date.now() - 61000) } });
    assert.equal((await ask('9876543210')).status, 200);
  }
  await models.PhoneOtp.updateMany({}, { $set: { lastSentAt: new Date(Date.now() - 61000) } });
  const limited = await ask('9876543210');
  assert.equal(limited.body.error.code, 'OTP_LIMIT_REACHED');
  assert.equal(sends.length, 5);
});

test('bad numbers and web origins are refused before any SMS', async () => {
  for (const phone of ['12345', '+1 415 555 0100', 'not a phone']) {
    assert.equal((await ask(phone)).body.error.code, 'VALIDATION_ERROR');
  }
  const web = await request(app).post('/api/v1/auth/otp/request').set('Origin', 'https://example.com').send({ phone: '9876543210' });
  assert.equal(web.status, 403);
  assert.deepEqual(sends, []);
});

test('an email account adds a phone, then signs in with it; a taken phone is refused before sending', async () => {
  await models.UserAccount.create({ email: 'owner@example.com', passwordHash, status: 'active' });
  const bearer = (await post('/api/v1/auth/login', { email: 'owner@example.com', password, client: 'mobile' })).body.data.accessToken;
  assert.equal((await post('/api/v1/account/phone/request', { phone: '9123456780' }, bearer)).status, 200);
  assert.equal((await post('/api/v1/account/phone/confirm', { phone: '9123456780', code: '000000' }, bearer)).body.error.code, 'INVALID_OTP');
  const confirmed = await post('/api/v1/account/phone/confirm', { phone: '9123456780', code: '246810' }, bearer);
  assert.deepEqual(confirmed.body.data, { phone: '+919123456780', phoneVerified: true, linked: [] });
  assert.equal((await ask('9123456780')).status, 200);
  assert.equal((await verify('9123456780')).body.data.status, 'signed_in');

  await newOwner('9876543210');
  sends = [];
  const taken = await post('/api/v1/account/phone/request', { phone: '9876543210' }, bearer);
  assert.equal(taken.body.error.code, 'PHONE_ALREADY_REGISTERED'); assert.deepEqual(sends, []);
});

test('a code for one account cannot confirm a phone change on another', async () => {
  await models.UserAccount.create({ email: 'a@example.com', passwordHash, status: 'active' });
  await models.UserAccount.create({ email: 'b@example.com', passwordHash, status: 'active' });
  const login = async (email) => (await post('/api/v1/auth/login', { email, password, client: 'mobile' })).body.data.accessToken;
  const a = await login('a@example.com'); const b = await login('b@example.com');
  await post('/api/v1/account/phone/request', { phone: '9123456780' }, a);
  const stolen = await post('/api/v1/account/phone/confirm', { phone: '9123456780', code: '246810' }, b);
  assert.equal(stolen.body.error.code, 'INVALID_OTP');
});

test('a phone-only account has no password or email to manage, and deletes with a phone code', async () => {
  const { accessToken } = await newOwner();
  const security = (path, body) => post(`/api/v1/account${path}`, body, accessToken);
  assert.equal((await security('/password', { currentPassword: 'x', newPassword: 'abcd' })).body.error.code, 'PASSWORD_NOT_SET');
  assert.equal((await security('/email-verification', {})).body.error.code, 'EMAIL_NOT_SET');
  await models.PhoneOtp.updateMany({}, { $set: { lastSentAt: new Date(Date.now() - 61000) } });
  assert.equal((await security('/confirm-code', {})).status, 200);
  const wrong = await post('/api/v1/auth/account-deletion-request',
    { otpCode: '111111', acknowledgement: 'REQUEST_ACCOUNT_DELETION' }, accessToken);
  assert.equal(wrong.body.error.code, 'ACCOUNT_DELETION_PASSWORD_INVALID');
  const both = await post('/api/v1/auth/account-deletion-request',
    { otpCode: '246810', currentPassword: 'x', acknowledgement: 'REQUEST_ACCOUNT_DELETION' }, accessToken);
  assert.equal(both.body.error.code, 'VALIDATION_ERROR');
  const requested = await post('/api/v1/auth/account-deletion-request',
    { otpCode: '246810', acknowledgement: 'REQUEST_ACCOUNT_DELETION' }, accessToken);
  assert.ok([200, 201, 202].includes(requested.status), JSON.stringify(requested.body));
});

test('a phone-only owner adds an email with a phone code; an email-only owner cannot remove theirs', async () => {
  const { accessToken } = await newOwner();
  const gym = await models.Gym.findOne().lean();
  const profile = (body, bearer = accessToken) => request(app).patch(`/api/v1/gyms/${gym._id}/owner-profile`)
    .set('Authorization', `Bearer ${bearer}`).send({ displayName: 'Ravi Kumar', phone: '', gymName: 'Iron Den',
      gymContactPhone: '', gymContactEmail: '', ...body });
  assert.equal((await profile({ email: 'ravi@example.com' })).body.error.code, 'PROFILE_PASSWORD_REQUIRED');
  await models.PhoneOtp.updateMany({}, { $set: { lastSentAt: new Date(Date.now() - 61000) } });
  await post('/api/v1/account/confirm-code', {}, accessToken);
  const added = await profile({ email: 'ravi@example.com', otpCode: '246810' });
  assert.equal(added.status, 200, JSON.stringify(added.body)); assert.equal(added.body.data.email, 'ravi@example.com');

  await models.UserAccount.create({ email: 'mail@example.com', passwordHash, status: 'active' });
  const other = await post('/api/v1/auth/login', { email: 'mail@example.com', password, client: 'mobile' });
  const otherUser = await models.UserAccount.findOne({ email: 'mail@example.com' }).lean();
  await models.GymAccess.create({ userId: otherUser._id, gymId: gym._id, role: 'admin', status: 'active' });
  const removed = await profile({ email: '', currentPassword: password }, other.body.data.accessToken);
  assert.equal(removed.body.error.code, 'ACCOUNT_NEEDS_SIGN_IN_METHOD');
});

test('BLACKSMS delivers a code made here; the key stays in a header and the code is checked here', async () => {
  const calls = []; const warnings = [];
  let answer = { status: 1, message: 'OTP sent successfully via SMS' };
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return { ok: answer.status === 1, status: answer.status === 1 ? 200 : 400, json: async () => answer };
  };
  const logger = { warn: (...args) => warnings.push(JSON.stringify(args)) };
  const sms = createBlackSmsProvider({ apiKey: 'test-key-123', senderId: '716', fetchImpl, logger, makeCode: () => '482913' });
  const record = await sms.send('9876543210');
  assert.equal(calls[0].url, 'https://blacksms.in/sms');
  assert.doesNotMatch(calls[0].url, /test-key-123|482913/);
  assert.equal(calls[0].options.headers.Authorization, 'test-key-123');
  assert.deepEqual(JSON.parse(calls[0].options.body), { sender_id: '716', variables_values: '482913', numbers: '9876543210' });
  // Only a digest of the code is kept, bound to the number.
  assert.doesNotMatch(JSON.stringify(record), /482913/);
  assert.equal(await sms.verify('9876543210', '482913', record), true);
  assert.equal(await sms.verify('9876543210', '482914', record), false);
  assert.equal(await sms.verify('9123456780', '482913', record), false);
  assert.equal(await sms.verify('9876543210', '482913', {}), false);

  answer = { status: 0, message: 'Invalid sender ID for 9876543210' };
  await assert.rejects(sms.send('9876543210'), { code: 'OTP_DELIVERY_UNAVAILABLE' });
  assert.match(warnings.at(-1), /Invalid sender ID/);
  assert.doesNotMatch(warnings.join(), /9876543210|482913|test-key-123/);

  const noSender = createBlackSmsProvider({ apiKey: 'k-12345678', fetchImpl, logger });
  await assert.rejects(noSender.send('9876543210'), { code: 'OTP_DELIVERY_UNAVAILABLE' });
  const gatewayError = createBlackSmsProvider({ apiKey: 'k-12345678', senderId: '716', logger,
    fetchImpl: async () => ({ ok: false, status: 502, json: async () => { throw new SyntaxError('error code: 502'); } }) });
  await assert.rejects(gatewayError.send('9876543210'), { code: 'OTP_DELIVERY_UNAVAILABLE' });
  const down = createBlackSmsProvider({ apiKey: 'k-12345678', senderId: '716',
    fetchImpl: async () => { throw new Error('ECONNRESET https://x?key'); } });
  await assert.rejects(down.send('9876543210'), { code: 'OTP_DELIVERY_UNAVAILABLE' });
});

test('without an SMS provider, phone sign-in says it is unavailable', async () => {
  app = createApp({ config, database, recoveryDelivery: delivery, otpProvider: null });
  const response = await ask('9876543210');
  assert.equal(response.status, 503); assert.equal(response.body.error.code, 'OTP_DELIVERY_UNAVAILABLE');
});

test('settings: BLACKSMS needs a key and the test provider is refused in production', () => {
  const base = { ...testAuthEnv, MONGO_URI: isolated.uri };
  assert.throws(() => loadConfig({ ...base, OTP_PROVIDER: 'blacksms' }), /BLACKSMS_API_KEY/);
  assert.throws(() => loadConfig({ ...base, NODE_ENV: 'production', OTP_PROVIDER: 'test' }), /OTP_PROVIDER/);
  const otp = loadConfig({ ...base, OTP_PROVIDER: 'blacksms', BLACKSMS_API_KEY: 'abcdefgh12', BLACKSMS_SENDER_ID: '716' }).otp;
  assert.equal(otp.provider, 'blacksms'); assert.equal(otp.blackSmsSenderId, '716');
  assert.throws(() => loadConfig({ ...base, BLACKSMS_SENDER_ID: 'bad id!' }), /BLACKSMS_SENDER_ID/);
});

test('the identity migration swaps the old full email index for one that allows phone-only accounts', async () => {
  await models.UserAccount.collection.dropIndexes();
  await models.UserAccount.collection.createIndex({ normalizedEmail: 1 }, { name: 'account_email_unique', unique: true });
  await migrateIdentityIndexes(database.connection);
  const indexes = await models.UserAccount.listIndexes();
  const email = indexes.find((index) => index.name === 'account_email_unique');
  assert.deepEqual(email.partialFilterExpression, { normalizedEmail: { $type: 'string' } });
  assert.ok(indexes.some((index) => index.name === 'account_phone_unique' && index.unique));
  // Two phone-only accounts can now exist side by side.
  await models.UserAccount.create({ phone: '+919000000001', phoneKey: '9000000001', phoneVerifiedAt: new Date(), status: 'active' });
  await models.UserAccount.create({ phone: '+919000000002', phoneKey: '9000000002', phoneVerifiedAt: new Date(), status: 'active' });
  await assert.rejects(models.UserAccount.create({ status: 'active' }), /email or a phone/);
});
