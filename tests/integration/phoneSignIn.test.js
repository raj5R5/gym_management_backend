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
  config = loadConfig({ ...testAuthEnv, NODE_ENV: 'test', LOG_LEVEL: 'silent',
    MONGO_URI: isolated.uri, ALLOWED_ORIGINS: 'https://frontend.example' });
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
const login = (credentials) => post('/api/v1/auth/login', credentials);
const resetRequest = (phone) => post('/api/v1/auth/password-reset/phone/request', { phone });
const resetConfirm = (phone, password, code = '246810') => post('/api/v1/auth/password-reset/phone/confirm', { phone, code, password });
const me = (bearer) => request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${bearer}`);
const phoneIdentity = (phoneKey) => ({ phone: `+91${phoneKey}`, phoneKey, phoneVerifiedAt: new Date(), status: 'active' });
async function newOwner(phone = '9876543210', extra = {}) {
  assert.equal((await ask(phone)).status, 200);
  const verified = await verify(phone);
  assert.equal(verified.body.data.status, 'new_account');
  const created = await post('/api/v1/auth/phone/register-owner', { signupToken: verified.body.data.signupToken,
    ownerFullName: 'Ravi Kumar', gymName: 'Iron Den', password, ...extra });
  assert.equal(created.status, 200);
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

test('an owner signs up with a phone and password and can log in without SMS', async () => {
  const data = await newOwner('+91 98765 43210', { password: ' ' });
  assert.equal(data.status, 'signed_in'); assert.ok(data.accessToken); assert.ok(data.refreshToken);
  assert.deepEqual(sends, ['9876543210']);
  const identity = (await me(data.accessToken)).body.data;
  assert.equal(identity.user.email, null); assert.equal(identity.user.phone, '+919876543210');
  assert.equal(identity.user.phoneVerified, true); assert.equal(identity.user.hasPassword, true);
  assert.equal(identity.gymAccess[0].role, 'admin');
  assert.equal(await models.Gym.countDocuments({ name: 'Iron Den' }), 1);
  const signedIn = await login({ phone: '098765-43210', password: ' ' });
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.body.data.user.id, data.user.id);
  assert.ok(signedIn.body.data.accessToken);
  assert.ok(signedIn.body.data.refreshToken);
  assert.deepEqual(sends, ['9876543210']);
});

test('phone login rejects wrong passwords, unverified phones, and passwordless or inactive accounts alike', async () => {
  await models.UserAccount.create([
    { ...phoneIdentity('9000000001'), passwordHash, email: 'owner@example.com' },
    { ...phoneIdentity('9000000002'), passwordHash, phoneVerifiedAt: undefined },
    { ...phoneIdentity('9000000003') },
    { ...phoneIdentity('9000000004'), passwordHash, status: 'inactive' },
  ]);
  const email = await login({ email: ' OWNER@example.com ', password });
  assert.equal(email.status, 200);
  const rejected = [
    { phone: '9000000001', password: 'wrong' },
    ...['9000000002', '9000000003', '9000000004', '9000000005'].map((phone) => ({ phone, password })),
  ];
  let genericError;
  for (const credentials of rejected) {
    const response = await login(credentials);
    assert.equal(response.status, 401);
    assert.equal(response.body.error.code, 'INVALID_CREDENTIALS');
    genericError ??= response.body.error;
    assert.deepEqual(response.body.error, genericError);
  }
  for (const credentials of [{ password }, { phone: '9000000001', email: 'owner@example.com', password }]) {
    assert.equal((await login(credentials)).body.error.code, 'VALIDATION_ERROR');
  }
  assert.deepEqual(sends, []);
  assert.equal(await models.AuthSession.countDocuments(), 1);
});

test('phone login shares the lockout across number formats, for known and unknown numbers', async () => {
  await models.UserAccount.create({ ...phoneIdentity('9000000001'), passwordHash });
  for (const phone of ['9000000001', '9000000002']) {
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await login({ phone: `+91 ${phone}`, password: 'wrong' })).body.error.code, 'INVALID_CREDENTIALS');
    }
    const locked = await login({ phone, password });
    assert.equal(locked.status, 429);
    assert.equal(locked.body.error.code, 'ACCOUNT_TEMPORARILY_LOCKED');
  }
});

test('the sign-up ticket works once and a used phone cannot make a second account', async () => {
  await ask('9876543210'); const first = (await verify('9876543210')).body.data;
  const body = { signupToken: first.signupToken, ownerFullName: 'Ravi', gymName: 'Gym One' };
  assert.equal((await post('/api/v1/auth/phone/register-owner', body)).body.error.code, 'VALIDATION_ERROR');
  assert.equal((await post('/api/v1/auth/phone/register-owner', { ...body, password })).status, 200);
  const again = await post('/api/v1/auth/phone/register-owner', { ...body, password, gymName: 'Gym Two' });
  assert.equal(again.body.error.code, 'SIGNUP_TICKET_INVALID');
  assert.equal(await models.UserAccount.countDocuments(), 1);
});

test('a member or trainer must set a password to use the signup ticket and can log in with it', async () => {
  const phone = '9876543210';
  assert.equal((await ask(phone)).status, 200);
  const verified = (await verify(phone)).body.data;
  assert.equal(verified.status, 'new_account');
  const path = '/api/v1/auth/phone/register-account';
  const body = { signupToken: verified.signupToken, displayName: 'Ravi' };
  for (const invalid of [undefined, '', 'a'.repeat(129)]) {
    assert.equal((await post(path, { ...body, password: invalid })).body.error.code, 'VALIDATION_ERROR');
  }
  const created = await post(path, { ...body, password: 'a'.repeat(128) });
  assert.equal(created.status, 200);
  assert.equal(created.body.data.user.hasPassword, true);
  const signedIn = await login({ phone, password: 'a'.repeat(128) });
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.body.data.user.id, created.body.data.user.id);
});

test('signup verification for an existing phone never creates a session or returns credentials', async () => {
  await models.UserAccount.create([
    phoneIdentity('9876543210'),
    { ...phoneIdentity('9123456780'), phoneVerifiedAt: undefined },
  ]);
  for (const phone of ['98765 43210', '9123456780']) {
    assert.equal((await ask(phone)).status, 200);
    const known = await verify(phone);
    assert.equal(known.status, 200);
    assert.deepEqual(known.body.data, { status: 'account_exists' });
    assert.equal(known.headers['set-cookie'], undefined);
    assert.equal((await verify(phone)).body.error.code, 'INVALID_OTP');
  }
  assert.equal((await login({ phone: '9876543210', code: '246810' })).body.error.code, 'VALIDATION_ERROR');
  assert.equal(await models.AuthSession.countDocuments(), 0);
  assert.equal(await models.RefreshTokenRecord.countDocuments(), 0);
  assert.equal(await models.PhoneSignupTicket.countDocuments(), 0);
});

test('reset requests respond identically and enforce SMS limits for active verified accounts', async () => {
  await models.UserAccount.create([
    phoneIdentity('9000000001'),
    { ...phoneIdentity('9000000002'), phoneVerifiedAt: undefined },
    { ...phoneIdentity('9000000003'), status: 'inactive' },
  ]);
  for (const phone of ['+91 9000000001', '9000000002', '9000000003', '9000000004', '09000000001']) {
    const response = await resetRequest(phone);
    assert.equal(response.status, 200);
    assert.deepEqual(response.body.data, { sent: true });
    await app.locals.recoveryService.drain();
  }
  assert.deepEqual(sends, ['9000000001']);
  for (let i = 0; i < 5; i += 1) {
    await models.PhoneOtp.updateOne({ phoneKey: '9000000001', purpose: 'reset' },
      { $set: { lastSentAt: new Date(Date.now() - 61000) } });
    assert.equal((await resetRequest('9000000001')).status, 200);
    await app.locals.recoveryService.drain();
  }
  assert.equal(sends.length, 5);
  const rateLimited = await resetRequest('9000000001');
  assert.equal(rateLimited.status, 200);
  assert.deepEqual(rateLimited.body.data, { sent: true });
  await app.locals.recoveryService.drain();
  assert.equal(sends.length, 5);
});

test('phone reset sets a password for a legacy account, revokes old credentials, and signs in once', async () => {
  const phone = '9876543210';
  const first = await newOwner(phone, { email: 'owner@example.com' });
  const other = await login({ email: 'owner@example.com', password });
  assert.equal(other.status, 200);
  const oldSessions = await models.AuthSession.find({ userId: first.user.id }).distinct('_id');
  assert.equal(oldSessions.length, 2);
  // Preserve the sessions a legacy account could have opened by SMS.
  await models.UserAccount.updateOne({ _id: first.user.id }, { $unset: { passwordHash: '', credentialVersion: '' } });
  assert.equal((await login({ phone, password })).body.error.code, 'INVALID_CREDENTIALS');
  assert.equal((await resetRequest('+91 98765 43210')).status, 200);
  await app.locals.recoveryService.drain();
  const newPassword = 'new password';
  assert.equal((await resetConfirm(phone, newPassword, '111111')).body.error.code, 'INVALID_OTP');
  const attempts = await Promise.all([resetConfirm(phone, newPassword), resetConfirm(phone, newPassword)]);
  const reset = attempts.find((result) => result.status === 200);
  assert.ok(reset);
  assert.equal(attempts.find((result) => result !== reset).body.error.code, 'INVALID_OTP');
  assert.equal(reset.body.data.user.id, first.user.id);
  assert.equal(reset.body.data.user.hasPassword, true);
  assert.equal(reset.body.data.tokenType, 'Bearer');
  assert.equal((await me(reset.body.data.accessToken)).status, 200);
  for (const old of [first, other.body.data]) {
    assert.equal((await me(old.accessToken)).status, 401);
    assert.equal((await post('/api/v1/auth/refresh', { refreshToken: old.refreshToken })).status, 401);
  }
  assert.equal(await models.AuthSession.countDocuments({ _id: { $in: oldSessions }, status: 'revoked' }), 2);
  assert.equal(await models.RefreshTokenRecord.countDocuments({ sessionId: { $in: oldSessions }, revokedAt: { $type: 'date' } }), 2);
  assert.equal((await post('/api/v1/auth/refresh', { refreshToken: reset.body.data.refreshToken })).status, 200);
  assert.equal((await login({ phone, password })).body.error.code, 'INVALID_CREDENTIALS');
  assert.equal((await login({ phone, password: newPassword })).status, 200);
  assert.equal((await login({ email: 'owner@example.com', password: newPassword })).status, 200);
});

test('signup, expired, and stale credential-version codes cannot reset a password', async () => {
  const phone = '9876543210';
  const user = await models.UserAccount.create({ ...phoneIdentity(phone), passwordHash });
  assert.equal((await ask(phone)).status, 200);
  assert.equal((await resetConfirm(phone, 'new')).body.error.code, 'INVALID_OTP');
  assert.equal((await resetRequest(phone)).status, 200);
  await app.locals.recoveryService.drain();
  const proof = { phoneKey: phone, purpose: 'reset' };
  await models.PhoneOtp.updateOne(proof, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  assert.equal((await resetConfirm(phone, 'new')).body.error.code, 'INVALID_OTP');
  await models.PhoneOtp.updateOne(proof, { $set: { expiresAt: new Date(Date.now() + 60000) } });
  await models.UserAccount.updateOne({ _id: user._id }, { $inc: { credentialVersion: 1 } });
  assert.equal((await resetConfirm(phone, 'new')).body.error.code, 'INVALID_OTP');
  assert.equal((await login({ phone, password })).status, 200);
});

test('web phone reset uses the login cookie and rejects mobile token delivery from a browser', async () => {
  const phone = '9876543210';
  const origin = 'https://frontend.example';
  const path = '/api/v1/auth/password-reset/phone/confirm';
  await models.UserAccount.create({ ...phoneIdentity(phone), passwordHash });
  assert.equal((await resetRequest(phone)).status, 200);
  await app.locals.recoveryService.drain();
  const body = { phone, code: '246810', password: 'new password' };
  const denied = await request(app).post(path).set('Origin', origin).send({ ...body, client: 'mobile' });
  assert.equal(denied.status, 401);
  const reset = await request(app).post(path).set('Origin', origin).send(body);
  assert.equal(reset.status, 200);
  assert.ok(reset.body.data.accessToken);
  assert.equal(reset.body.data.refreshToken, undefined);
  assert.match(reset.headers['set-cookie'][0], /^__Secure-gymRefresh=.*; HttpOnly; Secure; SameSite=Strict$/);
  assert.equal((await login({ phone, password })).body.error.code, 'INVALID_CREDENTIALS');
  assert.equal((await login({ phone, password: body.password })).status, 200);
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
  const phoneLogin = await login({ phone: '9123456780', password });
  assert.equal(phoneLogin.status, 200);
  assert.equal(phoneLogin.body.data.user.email, 'owner@example.com');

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

test('a legacy phone-only account has no password or email to manage, and deletes with a phone code', async () => {
  const { accessToken, user } = await newOwner();
  await models.UserAccount.updateOne({ _id: user.id }, { $unset: { passwordHash: '' } });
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

test('without an SMS provider, signup verification cannot send but reset requests respond generically', async () => {
  app = createApp({ config, database, recoveryDelivery: delivery, otpProvider: null });
  await models.UserAccount.create(phoneIdentity('9876543210'));
  const response = await ask('9876543210');
  assert.equal(response.status, 503); assert.equal(response.body.error.code, 'OTP_DELIVERY_UNAVAILABLE');
  const reset = await resetRequest('9876543210');
  assert.equal(reset.status, 200);
  assert.deepEqual(reset.body.data, { sent: true });
  await app.locals.recoveryService.drain();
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
