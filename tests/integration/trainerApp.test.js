const { describe, test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const mongoose = require('mongoose');
const request = require('supertest');
const { startTestMongo } = require('../helpers/mongo');
const { testAuthEnv } = require('../helpers/authConfig');
const { loadConfig } = require('../../src/config/env');
const { createDatabase } = require('../../src/config/database');
const { createLogger } = require('../../src/config/logger');
const { createApp } = require('../../src/app');
const { initializePasswords, hashPassword } = require('../../src/modules/auth/password');
const { getTrainerVisitModel } = require('../../src/modules/trainerVisits/visit.model');
const { localDate } = require('../../src/modules/gymDashboard/dashboard.period');
const { createDailyPush } = require('../../src/modules/push/push.daily');
const { createTrainerPush } = require('../../src/modules/push/push.trainers');
const { createNotificationService } = require('../../src/modules/notifications/notification.service');
const { createMemberOverviewService } = require('../../src/modules/memberOverview/overview.service');

const DAY = 86_400_000;
const timezone = 'Asia/Kolkata';
const day = (offset = 0) => new Date(new Date(localDate(new Date(), timezone)).getTime() + offset * DAY);
const label = (offset) => day(offset).toISOString().slice(0, 10);

test('trainer visits enforce QR entry and gym-local date labels and allow repeated visits on a day', async () => {
  const Visit = getTrainerVisitModel(mongoose.createConnection());
  const id = new mongoose.Types.ObjectId();
  const visit = { gymId: id, trainerId: id, userId: id, checkedInAt: new Date(), visitDate: day(), method: 'qr' };
  await new Visit(visit).validate();
  await assert.rejects(new Visit({ ...visit, method: 'manual' }).validate(), { name: 'ValidationError' });
  await assert.rejects(new Visit({ ...visit, visitDate: new Date(+day() + 1) }).validate(), { name: 'ValidationError' });
  assert.throws(() => new Visit({ ...visit, memberId: id }), { name: 'StrictModeError' });
  assert.ok(Visit.schema.indexes().some(([keys, options]) =>
    keys.gymId === 1 && keys.trainerId === 1 && keys.visitDate === 1 && !options.unique));
});

test('daily trainer reminders include an expiring client beyond the notification centre limit', async () => {
  const { Types } = mongoose;
  const gymId = new Types.ObjectId();
  const rows = Array.from({ length: 301 }, (_, i) => ({
    member: { id: String(new Types.ObjectId()), firstName: String(i), status: 'active' },
    membership: { state: 'active', expiringSoon: i === 300, daysLeft: i === 300 ? 3 : 20 },
    balancePaise: 100, daysSinceLastVisit: 0,
  }));
  const calendar = { day: day(), label: label(0) };
  const empty = { find: () => empty, select: () => empty, sort: () => empty, limit: () => empty, lean: async () => [] };
  const service = createNotificationService({ Lead: empty, MemberProfile: empty, PaymentClaim: empty,
    overviewService: { rowsForGym: async () => ({ rows, calendar }) } });
  const { list, trainerExpiries } = await service.dailyItemsForGym(gymId);
  assert.equal(list.length, 300);
  assert.ok(list.every((item) => item.kind === 'dues'));
  assert.deepEqual(trainerExpiries.map((item) => item.member.id), [rows[300].member.id]);
});

describe('trainer app API', () => {
  const password = randomBytes(24).toString('base64url');
  let isolated, database, models, config, passwordHash, app, gym, other, owner, trainer, profile, pushes;
  const sender = { async send(tokens, message) { pushes.push({ tokens, ...message }); return []; } };
  const gymPath = (route) => `/api/v1/gyms/${gym.id}/${route}`;
  const me = (route, selected = gym) => `/api/v1/me/gyms/${selected.id}/${route}`;
  function send(method, url, token, body) {
    const pending = request(app)[method](url);
    if (token) pending.set('Authorization', `Bearer ${token}`);
    return body === undefined ? pending : pending.send(body);
  }
  const scan = (token, selected = gym) => send('post', '/api/v1/me/check-in', token, { code: selected.checkInCode });
  async function account(name, role) {
    const user = await models.UserAccount.create({ email: `${name}@example.com`, passwordHash, status: 'active' });
    await models.GymAccess.create({ userId: user._id, gymId: gym._id, role, status: 'active' });
    return user;
  }
  async function login(user) {
    const res = await send('post', '/api/v1/auth/login', null, { email: user.email, password, client: 'mobile' }).expect(200);
    return res.body.data.accessToken;
  }
  function member(firstName, n, fields = {}) {
    return models.MemberProfile.create({ gymId: gym._id, memberCode: `ME${n}`, firstName,
      phone: String(9876543200 + n), ...fields });
  }
  const links = (client) => ({ trainerId: profile.id, memberId: client.id });
  function grantPlan(client, end) {
    return models.MemberSubscription.create({ gymId: gym._id, memberId: client._id, membershipPlanId: new mongoose.Types.ObjectId(),
      startDate: day(-10), endDate: day(end), durationDaysSnapshot: 10 + end, pricePaiseSnapshot: 1000,
      planNameSnapshot: 'Monthly', status: 'active' });
  }
  function holiday(title, start, end, status = 'active') {
    return models.Holiday.create({ gymId: gym._id, title, startDate: day(start), endDate: day(end), days: end - start + 1, status });
  }
  async function registerPhone(user) {
    const token = randomBytes(32).toString('hex');
    await models.PushDevice.create({ userId: user._id, token, platform: 'ios', lastSeenAt: new Date() });
    return token;
  }

  before(async () => {
    isolated = await startTestMongo({ replicaSet: true });
    await initializePasswords();
    passwordHash = await hashPassword(password);
    config = loadConfig({ ...testAuthEnv, NODE_ENV: 'test', LOG_LEVEL: 'silent', MONGO_URI: isolated.uri });
    database = createDatabase({ logger: createLogger(config) });
    await database.connect(config);
    createApp({ config, database, pushSender: sender });
    models = database.connection.models;
    await Promise.all(Object.values(models).map((model) => model.createIndexes()));
  });
  after(async () => {
    try { await database?.disconnect(); } finally { await isolated?.stop(); }
  });
  beforeEach(async () => {
    await Promise.all(Object.values(models).map((model) => model.deleteMany({})));
    pushes = [];
    app = createApp({ config, database, pushSender: sender });
    gym = await models.Gym.create({ name: 'Harbour', nameKey: 'harbour', checkInCode: 'a'.repeat(32), settings: { timezone } });
    other = await models.Gym.create({ name: 'Hill', nameKey: 'hill', checkInCode: 'b'.repeat(32) });
    owner = await account('owner', 'admin');
    trainer = await account('trainer', 'trainer');
    profile = await models.TrainerProfile.create({ gymId: gym._id, userId: trainer._id, trainerCode: 'TR01',
      firstName: 'Maya', lastName: 'Sen', phone: '9123456789' });
  });

  test('concurrent trainer scans claim one slot, prefer the trainer profile and return cooldown details', async () => {
    await member('Maya', 1, { userId: trainer._id });
    const token = await login(trainer);
    const results = await Promise.all([scan(token), scan(token)]);
    assert.deepEqual(results.map((res) => res.status).sort(), [201, 429]);
    const first = results.find((res) => res.status === 201).body.data;
    assert.equal(first.role, 'trainer');
    assert.equal(first.gymName, gym.name);
    assert.equal(first.visit.visitDate, label(0));
    assert.equal(Date.parse(first.nextCheckInAt) - Date.parse(first.visit.checkedInAt), 6 * 3600000);
    const error = results.find((res) => res.status === 429).body.error;
    assert.equal(error.code, 'CHECK_IN_TOO_SOON');
    assert.deepEqual(error.details, { lastCheckInAt: first.visit.checkedInAt, nextCheckInAt: first.nextCheckInAt });
    const visit = await models.TrainerVisit.findOne({ trainerId: profile._id });
    assert.equal(String(visit.userId), trainer.id);
    assert.equal(await models.MemberVisit.countDocuments(), 0);
    await models.TrainerProfile.updateOne({ _id: profile._id }, { lastCheckInAt: new Date(Date.now() - 6 * 3600000) });
    await scan(token).expect(201);
    assert.equal(await models.TrainerVisit.countDocuments(), 2);

    const user = await account('member', 'member');
    await grantPlan(await member('Asha', 2, { userId: user._id }), 3);
    assert.equal((await scan(await login(user)).expect(201)).body.data.role, 'member');
  });

  test('a closure leaves the slot available and a failed insert restores the previous timestamp', async (t) => {
    const token = await login(trainer);
    const closure = await holiday('Maintenance', -1, 0);
    const { error } = (await scan(token).expect(409)).body;
    assert.deepEqual([error.code, error.details], ['GYM_CLOSED_TODAY', { title: 'Maintenance', endDate: label(0) }]);
    assert.equal((await models.TrainerProfile.findById(profile._id)).lastCheckInAt, undefined);
    await models.Holiday.updateOne({ _id: closure._id }, { status: 'cancelled' });
    const previous = new Date(Date.now() - DAY);
    await models.TrainerProfile.updateOne({ _id: profile._id }, { lastCheckInAt: previous });
    const insert = t.mock.method(models.TrainerVisit, 'create', async () => { throw new Error('test insert failure'); });
    await scan(token).expect(500);
    assert.deepEqual((await models.TrainerProfile.findById(profile._id)).lastCheckInAt, previous);
    insert.mock.restore();
    await scan(token).expect(201);
  });

  test('home and feeds expose only scoped, sent trainer announcements and counted attendance days', async () => {
    const token = await login(trainer), admin = await login(owner);
    const home = () => send('get', me('trainer-home'), token).expect(200);
    assert.deepEqual((await home()).body.data.visits, {
      calendarDays: [], thisMonth: 0, lastCheckInAt: null, nextCheckInAt: null,
    });
    const visit = await scan(token).expect(201);
    const storedVisit = (offset, hour, fields = {}) => ({ gymId: gym._id, trainerId: profile._id, userId: trainer._id,
      visitDate: day(offset), checkedInAt: new Date(+day(offset) + hour * 3600000), method: 'qr', ...fields });
    await models.TrainerVisit.create([storedVisit(-1, 1), storedVisit(-1, 8), storedVisit(-139, 0), storedVisit(-140, 0),
      storedVisit(-2, 0, { trainerId: new mongoose.Types.ObjectId() }), storedVisit(-3, 0, { gymId: other._id })]);
    await Promise.all([holiday('Cleaning', -3, -3), holiday('Festival', 30, 30),
      holiday('Cancelled', 1, 1, 'cancelled'), holiday('Later', 31, 31)]);
    const announcement = (title, audience, offset, fields = {}) => ({ gymId: gym._id, title, body: 'News', audience,
      status: 'sent', sendAt: day(offset), sentAt: new Date(Date.now() + offset * DAY), ...fields });
    await models.Announcement.create([...Array.from({ length: 32 }, (_, i) =>
      announcement(`Message ${i}`, i % 2 ? 'trainers' : 'everyone', -i - 1)), announcement('Old', 'trainers', -91),
    announcement('Members', 'members', 0), announcement('Plans', 'active_members', 0),
    announcement('Scheduled', 'trainers', 0, { status: 'scheduled' }), announcement('Elsewhere', 'everyone', 0, { gymId: other._id })]);
    const data = (await home()).body.data;
    assert.deepEqual(data.gym, { name: gym.name });
    assert.equal(data.today, label(0));
    assert.deepEqual(data.visits.calendarDays, [label(0), label(-1), label(-139)]);
    assert.equal(data.visits.thisMonth, label(0).slice(0, 7) === label(-1).slice(0, 7) ? 2 : 1);
    assert.equal(data.visits.lastCheckInAt, visit.body.data.visit.checkedInAt);
    assert.equal(data.visits.nextCheckInAt, visit.body.data.nextCheckInAt);
    assert.deepEqual(data.holidays, [
      { title: 'Cleaning', startDate: label(-3), endDate: label(-3) },
      { title: 'Festival', startDate: label(30), endDate: label(30) },
    ]);
    const feed = (await send('get', me('trainer-announcements'), token).expect(200)).body.data.items;
    assert.deepEqual(feed.map((row) => row.title), Array.from({ length: 30 }, (_, i) => `Message ${i}`));
    assert.deepEqual(Object.keys(feed[0]).sort(), ['body', 'id', 'sentAt', 'title']);
    assert.deepEqual(data.announcements, feed.slice(0, 3));

    const history = gymPath(`trainers/${profile.id}/visits`);
    const recent = (await send('get', history, admin).expect(200)).body.data;
    assert.equal(recent.days, 30);
    assert.deepEqual(recent.items.map((row) => row.visitDate), [label(0), label(-1), label(-1)]);
    assert.deepEqual(Object.keys(recent.items[0]).sort(), ['checkedInAt', 'id', 'visitDate']);
    assert.ok(recent.items[1].checkedInAt > recent.items[2].checkedInAt);
    assert.equal((await send('get', history + '?days=140', admin).expect(200)).body.data.items.length, 4);
    await send('get', history + '?days=141', admin).expect(400);
    await send('get', history, token).expect(403);
  });

  test('trainer routes require current access, a linked active trainer, and the requested gym', async () => {
    const token = await login(trainer), admin = await login(owner);
    const memberToken = await login(await account('member', 'member'));
    const foreign = await models.TrainerProfile.create({ gymId: other._id, trainerCode: 'TR02', firstName: 'Away',
      lastName: 'Coach', phone: '9123456788' });
    await send('get', gymPath(`trainers/${foreign.id}/visits`), admin).expect(404);
    for (const route of ['trainer-home', 'trainer-announcements']) {
      await send('get', me(route)).expect(401);
      await send('get', me(route), admin).expect(403);
      await send('get', me(route), memberToken).expect(403);
      await send('get', me(route, other), token).expect(403);
    }
    assert.equal((await scan(token, other).expect(403)).body.error.code, 'NOT_A_MEMBER_HERE');
    await models.TrainerProfile.updateOne({ _id: profile._id }, { status: 'inactive' });
    assert.equal((await scan(token).expect(403)).body.error.code, 'NOT_A_MEMBER_HERE');
    await send('get', me('trainer-home'), token).expect(403);
    await models.TrainerProfile.updateOne({ _id: profile._id }, { status: 'active' });
    await models.GymAccess.updateOne({ gymId: gym._id, userId: trainer._id }, { status: 'suspended' });
    assert.equal((await scan(token).expect(403)).body.error.code, 'NOT_A_MEMBER_HERE');
    await send('get', me('trainer-announcements'), token).expect(403);
    assert.equal(await models.TrainerVisit.countDocuments(), 0);
  });

  test('owner assignments and committed PT sales notify the trainer once each, self assignments are silent', async () => {
    const token = await login(trainer), admin = await login(owner);
    const phone = await registerPhone(trainer);
    const client = await member('Ravi', 1), self = await member('Asha', 2);
    await send('post', gymPath('trainer-assignments/me'), token, { memberId: self.id }).expect(201);
    await send('post', gymPath('trainer-assignments'), admin, links(client)).expect(201);
    await send('post', gymPath('trainer-assignments'), admin, links(client)).expect(409);
    const sale = { ...links(self), sessions: 5, pricePaise: 5000 };
    await send('post', gymPath('pt/packages'), admin, { ...sale, payment: { amountPaise: 6000 } }).expect(409);
    await send('post', gymPath('pt/packages'), admin, sale).expect(201);
    for (let i = 0; pushes.length < 2 && i < 100; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.deepEqual(pushes.map((push) => push.body).sort(), ['New client: Asha', 'New client: Ravi']);
    for (const push of pushes) {
      assert.deepEqual(push.tokens, [phone]);
      assert.equal(push.title, gym.name);
      assert.deepEqual(push.data, { kind: 'trainer_client', gymId: gym.id });
    }
  });

  test('the daily job sends one scoped, deduplicated expiry summary after 9 AM gym-local', async () => {
    const phone = await registerPhone(trainer);
    const ravi = await member('Ravi', 1), asha = await member('Asha', 2), later = await member('Later', 3);
    const unassigned = await member('Unassigned', 4);
    await Promise.all([grantPlan(ravi, 3), grantPlan(asha, 0), grantPlan(later, 1), grantPlan(unassigned, 3)]);
    await models.TrainerMemberAssignment.create([ravi, later].map((client) => ({ gymId: gym._id, ...links(client) })));
    await models.PtPackage.create([ravi, asha].map((client) => ({ gymId: gym._id, ...links(client), name: 'PT',
      sessionsTotal: 2, pricePaise: 1000, startDate: day(-5), commissionPercent: 0, createdByUserId: owner._id })));
    const notificationService = createNotificationService({ ...models, overviewService: createMemberOverviewService(models) });
    const pushService = app.locals.pushService;
    const trainerPush = createTrainerPush({ ...models, pushService });
    const run = (time) => createDailyPush({ ...models, notificationService, pushService, trainerPush,
      clock: () => new Date(`${label(0)}T${time}+05:30`) }).runDue();
    await run('08:59:00');
    assert.equal(pushes.length, 0);
    await run('09:00:00');
    await run('12:00:00');
    const summaries = pushes.filter((push) => push.data.kind === 'trainer_daily');
    assert.equal(summaries.length, 1);
    assert.deepEqual(summaries[0].tokens, [phone]);
    assert.deepEqual(summaries[0].data, { kind: 'trainer_daily', gymId: gym.id });
    assert.match(summaries[0].body, /^2 of your clients' plans end soon:/);
    assert.match(summaries[0].body, /Asha \(today\)/);
    assert.match(summaries[0].body, /Ravi \(3 days\)/);
    assert.doesNotMatch(summaries[0].body, /Later|Unassigned/);
  });
});
