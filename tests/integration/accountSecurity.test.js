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

let isolated, database, config, models, app, owner, passwordHash, sent;
const password = randomBytes(24).toString('base64url');
const newPassword = randomBytes(24).toString('base64url');
const delivery = { configured: true,
  async sendRecovery() {}, async sendChanged({ email }) { sent.push(['changed', email]); },
  async sendVerification({ email, code }) { sent.push(['verify', email, code]); } };

before(async () => {
  await initializePasswords(); passwordHash = await hashPassword(password);
  isolated = await startTestMongo({ replicaSet: true });
  config = loadConfig({ ...testAuthEnv, NODE_ENV: 'test', LOG_LEVEL: 'silent', MONGO_URI: isolated.uri });
  database = createDatabase({ logger: createLogger(config) });
  await database.connect(config);
  createApp({ config, database, recoveryDelivery: delivery }); models = database.connection.models;
  await Promise.all(Object.values(models).map((model) => model.createIndexes()));
});
after(async () => {
  try { if (database) await database.disconnect(); } finally { if (isolated) await isolated.stop(); }
});
beforeEach(async () => {
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
  sent = []; app = createApp({ config, database, recoveryDelivery: delivery });
  owner = await models.UserAccount.create({ email: 'Owner@Example.com', passwordHash, status: 'active' });
});

const login = (pass = password, email = 'owner@example.com') =>
  request(app).post('/api/v1/auth/login').send({ email, password: pass, client: 'mobile' });
async function token() { const response = await login(); assert.equal(response.status, 200); return response.body.data; }
const call = (method, path, bearer, body) => {
  const pending = request(app)[method](`/api/v1/account${path}`).set('Authorization', `Bearer ${bearer}`);
  return body === undefined ? pending : pending.send(body);
};

test('five wrong passwords lock the email for 15 minutes, for unknown emails too', async () => {
  for (let i = 0; i < 5; i += 1) assert.equal((await login('wrong-password-123')).body.error.code, 'INVALID_CREDENTIALS');
  let response = await login();
  assert.equal(response.status, 429);
  assert.equal(response.body.error.code, 'ACCOUNT_TEMPORARILY_LOCKED');
  // An address with no account locks the same way: a lock says nothing about who has an account.
  for (let i = 0; i < 5; i += 1) await login('wrong-password-123', 'nobody@example.com');
  assert.equal((await login('x', 'nobody@example.com')).body.error.code, 'ACCOUNT_TEMPORARILY_LOCKED');
  // After the lock ends the right password works, and success clears the count.
  await models.LoginThrottle.updateMany({}, { $set: { lockedUntil: new Date(Date.now() - 1000) } });
  response = await login();
  assert.equal(response.status, 200);
  assert.equal(await models.LoginThrottle.countDocuments(), 1, 'success clears the owner record; the unknown email keeps its own');
});

test('changing the password needs the current one and signs out other devices', async () => {
  const phone = await token(); const tablet = await token();
  let response = await call('post', '/password', phone.accessToken, { currentPassword: 'not-it', newPassword });
  assert.equal(response.body.error.code, 'CURRENT_PASSWORD_INCORRECT');
  response = await call('post', '/password', phone.accessToken, { currentPassword: password, newPassword: password });
  assert.equal(response.body.error.code, 'PASSWORD_UNCHANGED');
  response = await call('post', '/password', phone.accessToken, { currentPassword: password, newPassword: 'short' });
  assert.equal(response.status, 400);
  response = await call('post', '/password', phone.accessToken, { currentPassword: password, newPassword });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.deepEqual(response.body.data, { changed: true, otherSessionsEnded: 1 });
  // This phone stays signed in; the tablet is signed out.
  assert.equal((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${phone.accessToken}`)).status, 200);
  assert.equal((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${tablet.accessToken}`)).status, 401);
  assert.equal((await login()).status, 401);
  assert.equal((await login(newPassword)).status, 200);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [['changed', 'Owner@Example.com']]);
});

test('lists signed-in devices and signs out the others', async () => {
  const phone = await token(); await token(); await token();
  let response = await call('get', '/sessions', phone.accessToken);
  assert.equal(response.body.data.length, 3);
  assert.equal(response.body.data.filter((row) => row.current).length, 1);
  response = await call('post', '/sessions/sign-out-others', phone.accessToken);
  assert.deepEqual(response.body.data, { otherSessionsEnded: 2 });
  response = await call('get', '/sessions', phone.accessToken);
  assert.deepEqual(response.body.data.map((row) => row.current), [true]);
});

test('email is verified with the emailed 6-digit code', async () => {
  const { accessToken } = await token();
  assert.equal((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${accessToken}`))
    .body.data.user.emailVerified, false);
  let response = await call('post', '/email-verification', accessToken);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const code = sent.find((row) => row[0] === 'verify')[2];
  assert.match(code, /^\d{6}$/);
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await call('post', '/email-verification/confirm', accessToken, { code: wrong })).body.error.code,
    'INVALID_VERIFICATION_CODE');
  response = await call('post', '/email-verification/confirm', accessToken, { code });
  assert.deepEqual(response.body.data, { emailVerified: true });
  assert.equal((await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${accessToken}`))
    .body.data.user.emailVerified, true);
  assert.equal((await call('post', '/email-verification', accessToken)).body.error.code, 'EMAIL_ALREADY_VERIFIED');
});

test('a code stops working after 5 wrong tries', async () => {
  const { accessToken } = await token();
  await call('post', '/email-verification', accessToken);
  const code = sent.find((row) => row[0] === 'verify')[2];
  const wrong = code === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i += 1) await call('post', '/email-verification/confirm', accessToken, { code: wrong });
  assert.equal((await call('post', '/email-verification/confirm', accessToken, { code })).body.error.code,
    'INVALID_VERIFICATION_CODE');
});

test('account endpoints need a signed-in user', async () => {
  assert.equal((await request(app).get('/api/v1/account/sessions')).status, 401);
  assert.equal((await request(app).post('/api/v1/account/password').send({})).status, 401);
});
