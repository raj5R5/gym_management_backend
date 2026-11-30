const { describe, test, before, after, beforeEach } = require('node:test');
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
const { weekStreak } = require('../../src/modules/memberHome/home.service');
const { localDate } = require('../../src/modules/gymDashboard/dashboard.period');

const DAY = 86_400_000;
const timezone = 'Pacific/Kiritimati';
const password = randomBytes(24).toString('base64url');
const day = (offset) => new Date(new Date(localDate(new Date(), timezone)).getTime() + offset * DAY);
const iso = (offset) => day(offset).toISOString().slice(0, 10);

test('adjacent holidays can close a whole Monday-start week, even with a manual visit', () => {
  const date = (n) => new Date(Date.UTC(2026, 5, n)); // 1 June was a Monday.
  const holidays = [{ startDate: date(8), endDate: date(10) }, { startDate: date(11), endDate: date(14) }];
  assert.equal(weekStreak([date(1), date(15)], date(16), holidays), 2);
  assert.equal(weekStreak([date(1), date(10)], date(16), holidays), 1);
  assert.equal(weekStreak([date(1), date(15)], date(16), holidays.slice(0, 1)), 1);
});

describe('announcements and holidays API', () => {
  let isolated, database, config, models, app, gym, other, plan, owner, member, trainer, profile, passwordHash, pushes;
  const device = (name) => `test-device-${name}-${'x'.repeat(24)}`;
  const sender = { async send(tokens, message) { pushes.push({ tokens, ...message }); return []; } };
  const path = (suffix, selected = gym) => `/api/v1/gyms/${selected.id}/${suffix}`;
  const me = (suffix, selected = gym) => `/api/v1/me/gyms/${selected.id}/${suffix}`;
  const message = (audience = 'everyone') => ({ title: ' News ', body: ' Message ', audience });
  const holiday = (start, end, extra) => ({ title: 'Maintenance', startDate: iso(start), endDate: iso(end),
    extendPlans: false, announce: false, ...extra });
  function send(method, url, bearer, body) {
    const pending = request(app)[method](url);
    if (bearer) pending.set('Authorization', `Bearer ${bearer}`);
    return body === undefined ? pending : pending.send(body);
  }
  async function login(account) {
    const response = await request(app).post('/api/v1/auth/login').send({ email: account.email, password, client: 'mobile' }).expect(200);
    return response.body.data.accessToken;
  }
  async function account(name, role, selected = gym, status = 'active') {
    const user = await models.UserAccount.create({ email: `${name}@example.com`, passwordHash, status: 'active' });
    await models.GymAccess.create({ userId: user._id, gymId: selected._id, role, status });
    await models.PushDevice.create({ userId: user._id, token: device(name), platform: 'ios', lastSeenAt: new Date() });
    return user;
  }
  async function subscription(start, end, status = 'active', record = profile) {
    return models.MemberSubscription.create({ gymId: record.gymId, memberId: record._id, membershipPlanId: plan._id,
      startDate: day(start), endDate: day(end), durationDaysSnapshot: end - start, pricePaiseSnapshot: 20000,
      planNameSnapshot: 'Monthly', status });
  }
  async function storedHoliday(start, end, title, status = 'active', selected = gym) {
    return models.Holiday.create({ gymId: selected._id, startDate: day(start), endDate: day(end), days: end - start + 1, title, status });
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
    gym = await models.Gym.create({ name: 'Harbour', nameKey: 'harbour', settings: { timezone } });
    other = await models.Gym.create({ name: 'Hill', nameKey: 'hill' });
    owner = await account('owner', 'admin');
    member = await account('member', 'member');
    trainer = await account('trainer', 'trainer');
    profile = await models.MemberProfile.create({ gymId: gym._id, userId: member._id, memberCode: 'ME01',
      firstName: 'Asha', phone: '9876543210' });
    plan = await models.MembershipPlan.create({ gymId: gym._id, name: 'Monthly', normalizedName: 'monthly',
      durationDays: 30, price: 20000 });
  });

  test('push and feed audiences respect gym access, linked plans and the exclusive end day', async () => {
    const token = await login(owner), memberToken = await login(member);
    await account('expired', 'member');
    await account('disabled', 'member', gym, 'inactive');
    await account('elsewhere', 'member', other);
    const sub = await subscription(-1, 1);
    for (const [audience, names] of [
      ['everyone', ['member', 'trainer', 'expired']], ['members', ['member', 'expired']],
      ['trainers', ['trainer']], ['active_members', ['member']],
    ]) {
      const body = 'a'.repeat(220);
      const res = await send('post', path('announcements'), token, { ...message(audience), body }).expect(201);
      const row = res.body.data;
      assert.equal(row.status, 'sent');
      assert.equal(row.title, 'News');
      assert.ok(row.sentAt && row.sendAt && row.createdAt);
      assert.equal(row.recipientCount, names.length);
      assert.deepEqual(pushes.at(-1), { title: 'News', body: 'a'.repeat(180), tokens: pushes.at(-1).tokens,
        data: { type: 'announcement', gymId: gym.id, announcementId: row.id } });
      assert.deepEqual(pushes.at(-1).tokens.toSorted(), names.map(device).sort());
    }
    const feed = async () => (await send('get', me('announcements'), memberToken).expect(200)).body.data.items;
    assert.equal((await feed()).length, 3);
    assert.deepEqual(Object.keys((await feed())[0]).sort(), ['id', 'title', 'body', 'sentAt'].sort());
    await models.MemberSubscription.deleteOne({ _id: sub._id });
    await subscription(-2, 0);
    await subscription(1, 5);
    assert.equal((await feed()).length, 2);
    const res = await send('post', path('announcements'), token, message('active_members')).expect(201);
    assert.equal(res.body.data.recipientCount, 0);
    assert.equal(pushes.length, 4);
  });

  test('only owners schedule and cancel, and simultaneous dispatchers deliver a due item once', async () => {
    const token = await login(owner), trainerToken = await login(trainer);
    const future = new Date(Date.now() + 120_000).toISOString();
    const create = (sendAt) => send('post', path('announcements'), token, { ...message(), sendAt });
    const first = (await create(future).expect(201)).body.data;
    assert.equal(first.status, 'scheduled');
    assert.equal(first.sentAt, null);
    assert.equal(first.recipientCount, null);
    assert.equal((await send('post', path(`announcements/${first.id}/cancel`), token, {}).expect(200)).body.data.status, 'cancelled');
    assert.equal((await send('post', path(`announcements/${first.id}/cancel`), token, {}).expect(409)).body.error.code,
      'ANNOUNCEMENT_NOT_SCHEDULED');
    await create(new Date(Date.now() - DAY).toISOString()).expect(400);
    await create(new Date(Date.now() + 61 * DAY).toISOString()).expect(400);
    for (const invalid of [{ title: '  ' }, { title: 'a'.repeat(81) }, { body: 'a'.repeat(1001) }, { audience: 'owners' }]) {
      await send('post', path('announcements'), token, { ...message(), ...invalid }).expect(400);
    }
    assert.equal((await create(new Date(Date.now() + 30_000).toISOString()).expect(201)).body.data.status, 'sent');
    const scheduled = (await create(future).expect(201)).body.data;
    const worker = app.locals.announcementDispatcher;
    assert.equal(await worker.runDue(), 0);
    await models.Announcement.updateOne({ _id: scheduled.id }, { $set: { sendAt: new Date(Date.now() - 1000) } });
    const counts = await Promise.all([worker.runDue(), worker.runDue()]);
    assert.equal(counts[0] + counts[1], 1);
    assert.equal(pushes.length, 2);
    assert.equal((await models.Announcement.findById(scheduled.id)).status, 'sent');
    for (const resource of ['holidays', 'announcements']) {
      await send('get', path(resource), undefined).expect(401);
      await send('get', path(resource), trainerToken).expect(403);
      await send('get', path(resource, other), token).expect(403);
    }
    await send('get', me('announcements'), trainerToken).expect(403);
    const memberToken = await login(member);
    await send('get', me('announcements', other), memberToken).expect(403);
    await models.MemberProfile.updateOne({ _id: profile._id }, { $set: { status: 'inactive' } });
    await send('get', me('announcements'), memberToken).expect(403);
    await models.UserAccount.updateOne({ _id: owner._id }, { $set: { status: 'inactive' } });
    await send('get', path('announcements'), token).expect(401);
  });

  test('feeds are bounded, recent, and sorted, and provider errors preserve the sent announcement', async (t) => {
    const now = Date.now();
    const records = Array.from({ length: 51 }, (_, i) => ({ gymId: gym._id, title: String(i), body: 'Update',
      status: 'sent', audience: 'members', createdAt: new Date(now - i * DAY), sendAt: new Date(now - i * DAY),
      sentAt: new Date(now - (i < 25 ? i : 91 + i) * DAY), recipientCount: 1 }));
    await models.Announcement.insertMany(records);
    const memberToken = await login(member), token = await login(owner);
    const feed = () => send('get', me('announcements'), memberToken).expect(200);
    assert.deepEqual((await feed()).body.data.items.map((row) => row.title), records.slice(0, 25).map((row) => row.title));
    await models.Announcement.updateMany({}, { $set: { sentAt: new Date(now) } });
    assert.equal((await feed()).body.data.items.length, 30);
    assert.equal((await send('get', path('announcements'), token).expect(200)).body.data.items.length, 50);
    t.mock.method(sender, 'send', async () => { throw new Error('Push unavailable'); });
    const res = await send('post', path('announcements'), token, message()).expect(201);
    assert.equal(res.body.data.recipientCount, 2);
    assert.equal(res.body.data.status, 'sent');
    assert.equal((await feed()).body.data.items[0].id, res.body.data.id);
  });

  test('a broadcast reaches more than one multicast batch and counts users across devices', async () => {
    await models.PushDevice.insertMany(Array.from({ length: 500 }, (_, i) => ({
      userId: member._id, token: device(i), platform: 'android', lastSeenAt: new Date() })));
    const res = await send('post', path('announcements'), await login(owner), message('members')).expect(201);
    assert.equal(res.body.data.recipientCount, 1);
    assert.deepEqual(pushes.map((push) => push.tokens.length), [500, 1]);
    assert.equal(new Set(pushes.flatMap((push) => push.tokens)).size, 501);
  });

  test('concurrent overlapping holidays apply each subscription extension once, with inclusive closed days', async () => {
    const token = await login(owner);
    const full = await subscription(-1, 10);
    const second = await models.MemberProfile.create({ gymId: gym._id, memberCode: 'ME02', firstName: 'Hari', phone: '9876543211' });
    const partial = await subscription(3, 12, 'active', second);
    const endInside = await subscription(-10, 3, 'active', second);
    await subscription(-5, 2, 'active', second); // Ends exactly when the holiday starts.
    await subscription(5, 10, 'active', second);
    await subscription(-1, 11, 'cancelled', second);
    await subscription(-1, 11, 'expired', second);
    const foreign = await subscription(-1, 10, 'active', { gymId: other._id, _id: profile._id });
    const data = holiday(2, 4, { extendPlans: true, announce: true });
    const pair = await Promise.all([1, 2].map(() => send('post', path('holidays'), token, data)));
    assert.deepEqual(pair.map((r) => r.status).sort(), [201, 409]);
    const row = pair.find((r) => r.status === 201).body.data;
    assert.equal(pair.find((r) => r.status === 409).body.error.code, 'HOLIDAY_OVERLAPS');
    assert.equal(row.extendedCount, 3);
    assert.equal(row.days, 3);
    const extensions = await models.HolidayExtension.find({ holidayId: row.id }).lean();
    assert.deepEqual(extensions.map((ext) => ext.days).sort(), [1, 2, 3]);
    for (const [sub, count, end] of [[full, 3, 13], [partial, 2, 14], [endInside, 1, 4], [foreign, 0, 10]]) {
      const stored = await models.MemberSubscription.findById(sub._id);
      await stored.validate();
      assert.equal(stored.holidayDays, count);
      assert.equal(stored.frozenDays, 0);
      assert.equal(stored.endDate.toISOString().slice(0, 10), iso(end));
    }
    await send('get', me('membership'), await login(member)).expect(200);
    assert.equal(pushes.length, 1);
    assert.equal(pushes[0].title, 'Gym closed: Maintenance');
    assert.match(pushes[0].body, /^We are closed from .+ to .+\.$/);
    assert.equal((await send('post', path(`holidays/${row.id}/cancel`), token, {}).expect(409)).body.error.code, 'HOLIDAY_PLANS_EXTENDED');
  });

  test('failed extension rolls back all changes and sends no closure notice', async (t) => {
    const sub = await subscription(-2, 10);
    t.mock.method(models.HolidayExtension, 'create', async () => { throw new Error('Storage failure'); });
    await send('post', path('holidays'), await login(owner), holiday(0, 0, { extendPlans: true, announce: true })).expect(500);
    assert.equal((await models.MemberSubscription.findById(sub._id)).endDate.getTime(), day(10).getTime());
    assert.equal(await models.Holiday.countDocuments(), 0);
    assert.equal(await models.HolidayExtension.countDocuments(), 0);
    assert.equal(await models.Announcement.countDocuments(), 0);
    assert.equal(pushes.length, 0);
  });

  test('holiday limits and listing, future cancellation, and self versus manual check-in', async () => {
    const token = await login(owner), memberToken = await login(member);
    await subscription(-2, 10);
    for (const data of [holiday(-1, 1), holiday(4, 3), holiday(1, 32), holiday(1, 1, { startDate: '2026-02-30' })]) {
      await send('post', path('holidays'), token, data).expect(400);
    }
    const future = (await send('post', path('holidays'), token, holiday(20, 50, { extendPlans: true })).expect(201)).body.data;
    assert.equal(future.extendedCount, 0);
    assert.equal((await send('post', path(`holidays/${future.id}/cancel`), token, {}).expect(200)).body.data.status, 'cancelled');
    await storedHoliday(-90, -90, 'Recent');
    await storedHoliday(-92, -91, 'Older');
    await storedHoliday(-145, -140, 'Calendar edge');
    await storedHoliday(-142, -141, 'Beyond calendar');
    await storedHoliday(30, 30, 'Upcoming');
    await storedHoliday(31, 31, 'Later');
    await storedHoliday(0, 0, 'Other gym', 'active', other);
    const today = (await send('post', path('holidays'), token, { title: ' Local closure ', startDate: iso(0), endDate: iso(0),
      announce: true }).expect(201)).body.data;
    assert.equal(today.extendPlans, false);
    assert.match(pushes[0].body, /^We are closed on .+\.$/);
    assert.equal((await send('post', path(`holidays/${today.id}/cancel`), token, {}).expect(409)).body.error.code, 'HOLIDAY_STARTED');
    const list = (await send('get', path('holidays'), token).expect(200)).body.data.items;
    assert.deepEqual(list.map((row) => row.title), ['Recent', 'Local closure', 'Upcoming', 'Later']);
    const home = (await send('get', me('home'), memberToken).expect(200)).body.data;
    assert.deepEqual(home.holidays.map((row) => row.title), ['Calendar edge', 'Older', 'Recent', 'Local closure', 'Upcoming']);
    const qr = (await send('get', path('check-in-qr'), token).expect(200)).body.data.qr;
    const refused = await send('post', '/api/v1/me/check-in', memberToken, { code: qr.split('/').at(-1) }).expect(409);
    assert.equal(refused.body.error.code, 'GYM_CLOSED_TODAY');
    assert.deepEqual(refused.body.error.details, { title: 'Local closure', endDate: iso(0) });
    await send('post', path('visits'), token, { memberId: profile.id }).expect(201);
  });
});
