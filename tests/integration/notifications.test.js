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

let isolated, database, config, models, app, gymA, gymB, admin, trainer, passwordHash, memberUser, riya, plan;
const password = randomBytes(24).toString('base64url');
const utcDay = (offset = 0) => { const value = new Date(); value.setUTCHours(0, 0, 0, 0); value.setUTCDate(value.getUTCDate() + offset); return value; };

function send(method, url, token, body) {
  const pending = request(app)[method](url);
  if (token) pending.set('Authorization', `Bearer ${token}`);
  if (body !== undefined) pending.send(body);
  return pending;
}
async function login(account = admin) {
  const response = await request(app).post('/api/v1/auth/login').send({ email: account.email, password, client: 'mobile' });
  assert.equal(response.status, 200); return response.body.data.accessToken;
}
let codes = 0;
async function member(firstName, gym = gymA) {
  codes += 1;
  return models.MemberProfile.create({ gymId: gym._id, memberCode: `ME${String(codes).padStart(3, '0')}`, firstName, lastName: 'Test', phone: '9876543210' });
}

before(async () => {
  await initializePasswords(); passwordHash = await hashPassword(password);
  isolated = await startTestMongo({ replicaSet: true });
  config = loadConfig({ ...testAuthEnv, NODE_ENV: 'test', LOG_LEVEL: 'silent', MONGO_URI: isolated.uri });
  database = createDatabase({ logger: createLogger(config) });
  await database.connect(config);
  createApp({ config, database }); models = database.connection.models;
  await Promise.all(Object.values(models).map((model) => model.createIndexes()));
});
after(async () => {
  try { if (database) await database.disconnect(); } finally { if (isolated) await isolated.stop(); }
});
beforeEach(async () => {
  await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
  app = createApp({ config, database });
  gymA = await models.Gym.create({ name: 'Gym A', nameKey: 'gym a', status: 'active',
    settings: { timezone: 'UTC', upiId: 'gyma@okaxis', upiPayeeName: 'Gym A' } });
  gymB = await models.Gym.create({ name: 'Gym B', nameKey: 'gym b', status: 'active' });
  admin = await models.UserAccount.create({ email: 'admin@example.com', passwordHash, status: 'active' });
  trainer = await models.UserAccount.create({ email: 'trainer@example.com', passwordHash, status: 'active' });
  memberUser = await models.UserAccount.create({ email: 'riya@example.com', passwordHash, status: 'active' });
  await models.GymAccess.create({ userId: admin._id, gymId: gymA._id, role: 'admin', status: 'active' });
  await models.GymAccess.create({ userId: trainer._id, gymId: gymA._id, role: 'trainer', status: 'active' });
  await models.GymAccess.create({ userId: memberUser._id, gymId: gymA._id, role: 'member', status: 'active' });
  riya = await member('Riya'); await models.MemberProfile.updateOne({ _id: riya._id }, { $set: { userId: memberUser._id } }, { overwriteImmutable: true });
  // Riya: a running plan with money still owed.
  plan = await models.MembershipPlan.create({ gymId: gymA._id, name: 'Monthly', normalizedName: 'monthly', durationDays: 30, price: 150000 });
});

async function period(profile, startOffset, days, price = 150000) {
  return models.MemberSubscription.create({ gymId: profile.gymId, memberId: profile._id, membershipPlanId: plan._id,
    startDate: utcDay(startOffset), endDate: utcDay(startOffset + days), durationDaysSnapshot: days,
    pricePaiseSnapshot: price, planNameSnapshot: plan.name, status: 'active' });
}
async function pay(sub, amountPaise) {
  return models.Payment.create({ gymId: sub.gymId, memberId: sub.memberId, subscriptionId: sub._id, amountPaise,
    paymentMethod: 'cash', paidAt: new Date(), status: 'succeeded', recordedByUserId: admin._id });
}

const notifications = (gym = gymA) => `/api/v1/gyms/${gym._id}/notifications`;
const kinds = (data) => data.map((item) => `${item.kind}:${item.member?.name ?? item.lead?.name}`).sort();

test('the owner sees what needs attention today, and it turns read once opened', async () => {
  // Riya: plan ends in 2 days and ₹500 is still owed.
  const riyaPlan = await period(riya, -28, 30);
  await pay(riyaPlan, 100000);
  // Arun: expired 3 days ago. Neha: expired long ago, no longer flagged.
  const arun = await member('Arun'); await period(arun, -33, 30);
  const neha = await member('Neha'); await period(neha, -60, 30);
  // Kabir: plan running, paid, birthday today, has not visited.
  const kabir = await member('Kabir'); const kabirPlan = await period(kabir, -5, 30); await pay(kabirPlan, 150000);
  const birth = utcDay(); birth.setUTCFullYear(1995);
  await models.MemberProfile.updateOne({ _id: kabir._id }, { $set: { dateOfBirth: birth } });
  // Visited today, so not inactive.
  await models.MemberVisit.create({ gymId: gymA._id, memberId: riya._id, visitDate: utcDay(), method: 'manual',
    checkedInAt: new Date(), recordedByUserId: admin._id, membershipState: 'active' });
  // An enquiry due today and a pending UPI report.
  await models.Lead.create({ gymId: gymA._id, firstName: 'Sam', phone: '9876500001', phoneDigits: '9876500001', source: 'walk_in', status: 'new', createdByUserId: admin._id,
    nextFollowUpOn: utcDay() });
  await models.PaymentClaim.create({ gymId: gymA._id, memberId: riya._id, subscriptionId: riyaPlan._id,
    amountPaise: 20000, reference: '123456789012', status: 'pending', createdByUserId: memberUser._id });
  // Another gym's data never shows up.
  const other = await member('Other', gymB);
  await models.MemberSubscription.create({ gymId: gymB._id, memberId: other._id, membershipPlanId: plan._id,
    startDate: utcDay(-29), endDate: utcDay(1), durationDaysSnapshot: 30, pricePaiseSnapshot: 1000,
    planNameSnapshot: 'Monthly', status: 'active' });

  const token = await login();
  let response = await send('get', notifications(), token);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const { data } = response.body.data;
  // Neha's plan ended long ago: no longer "expired", but her unpaid balance still shows.
  assert.deepEqual(kinds(data), [
    'birthday:Kabir Test', 'claim:Riya Test', 'dues:Arun Test', 'dues:Neha Test', 'dues:Riya Test',
    'expired:Arun Test', 'expiring:Riya Test', 'followup:Sam', 'inactive:Kabir Test',
  ]);
  const expiring = data.find((item) => item.kind === 'expiring');
  assert.equal(expiring.title, "Riya Test's Monthly ends in 2 days");
  assert.equal(data.find((item) => item.kind === 'dues' && item.member.name === 'Riya Test').amountPaise, 50000);
  assert.ok(data.every((item) => item.unread));
  assert.equal(response.body.data.unread, data.length);
  // Urgent items come first.
  assert.equal(data[0].severity, 'high');

  assert.equal((await send('post', `${notifications()}/seen`, token)).status, 200);
  response = await send('get', notifications(), token);
  assert.equal(response.body.data.unread, 0);
  // Something new after opening is unread again.
  await models.Lead.create({ gymId: gymA._id, firstName: 'Tara', phone: '9876500002', phoneDigits: '9876500002', source: 'walk_in', status: 'new', createdByUserId: admin._id,
    nextFollowUpOn: utcDay(-1) });
  response = await send('get', notifications(), token);
  assert.equal(response.body.data.unread, 1);
  const tara = response.body.data.data.find((item) => item.lead?.name === 'Tara');
  assert.deepEqual([tara.unread, tara.severity], [true, 'high']);
});

test('only gym owners can read notifications', async () => {
  assert.equal((await send('get', notifications(), await login(trainer))).status, 403);
  assert.equal((await send('get', notifications(), await login(memberUser))).status, 403);
  assert.equal((await send('get', notifications(gymB), await login())).status, 403);
  assert.equal((await send('get', notifications())).status, 401);
});
