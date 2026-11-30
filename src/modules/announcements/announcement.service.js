const { gymCalendar } = require('../gymDashboard/dashboard.period');

const DAY = 86_400_000;
const MINUTE = 60_000;

function fail(code) { throw Object.assign(new Error('Announcement operation failed.'), { code }); }
function dto(row) {
  return { id: String(row._id), title: row.title, body: row.body, audience: row.audience,
    // A claim records the dispatch instant and target count before contacting the provider.
    status: row.status === 'sending' ? 'sent' : row.status, sendAt: row.sendAt, sentAt: row.sentAt ?? null,
    recipientCount: row.recipientCount ?? null, createdAt: row.createdAt };
}

const activeOn = (gymId, day) => ({ gymId, status: 'active', startDate: { $lte: day }, endDate: { $gt: day } });

function createAnnouncementService({ Announcement, Gym, GymAccess, MemberSubscription, MemberProfile, UserAccount,
  pushService, logger, clock = () => new Date() }) {
  async function recipients(gymId, audience, session) {
    let calendar;
    try { calendar = await gymCalendar(Gym, gymId, clock(), session); }
    catch (error) { if (error.code === 'FORBIDDEN') return []; throw error; }
    const roles = audience === 'everyone' ? ['member', 'trainer'] : [audience === 'trainers' ? 'trainer' : 'member'];
    const access = { gymId, role: { $in: roles }, status: 'active' };
    if (audience === 'active_members') {
      const memberIds = await MemberSubscription.distinct('memberId', activeOn(gymId, calendar.day)).session(session);
      const userIds = await MemberProfile.distinct('userId', { gymId, _id: { $in: memberIds }, status: 'active' }).session(session);
      access.userId = { $in: userIds };
    }
    const users = await GymAccess.distinct('userId', access).session(session);
    return UserAccount.distinct('_id', { _id: { $in: users }, status: 'active' }).session(session);
  }

  // Holiday creation can save this claim in its own transaction. Network I/O is always after commit.
  async function prepareImmediate(gymId, fields, session = null) {
    const users = await recipients(gymId, fields.audience, session);
    const sentAt = clock();
    const [row] = await Announcement.create([{ ...fields, gymId, sendAt: fields.sendAt ?? sentAt,
      status: 'sending', sentAt, recipientCount: users.length }], { session });
    return { row, users };
  }

  async function deliver({ row, users }) {
    try {
      await pushService.sendToUsers(users, { title: row.title, body: Array.from(row.body).slice(0, 180).join(''),
        data: { type: 'announcement', gymId: String(row.gymId), announcementId: String(row._id) } });
    } catch { logger?.warn({ announcementId: String(row._id) }, 'Announcement push failed'); }
    await Announcement.updateOne({ _id: row._id, status: 'sending' }, { $set: { status: 'sent' } });
    return dto(row);
  }

  async function runDue() {
    const now = clock();
    // A process can exit between provider delivery and the final database write. Its durable
    // claim already has the target count. Finish publication without replaying a disputed push.
    await Announcement.updateMany({ status: 'sending', sentAt: { $lte: new Date(now.getTime() - 10 * MINUTE) } },
      { $set: { status: 'sent' } });
    const due = Announcement.find({ status: 'scheduled', sendAt: { $lte: now } }).sort({ sendAt: 1 }).lean().cursor();
    let sent = 0;
    for await (const item of due) {
      try {
        const users = await recipients(item.gymId, item.audience, null);
        const row = await Announcement.findOneAndUpdate({ _id: item._id, status: 'scheduled', sendAt: { $lte: now } },
          { $set: { status: 'sending', sentAt: clock(), recipientCount: users.length } }, { returnDocument: 'after' }).lean();
        if (row) { await deliver({ row, users }); sent += 1; }
      } catch { logger?.warn({ announcementId: String(item._id) }, 'Announcement dispatch failed'); }
    }
    return sent;
  }

  function start() {
    let running;
    function tick() {
      running ??= runDue().catch(() => logger?.warn('Announcement dispatch check failed'))
        .finally(() => { running = undefined; });
    }
    const timer = setInterval(tick, MINUTE);
    timer.unref();
    tick();
    return async () => { clearInterval(timer); await running; };
  }

  async function feed(gymId, audiences, now, limit) {
    const rows = await Announcement.find({ gymId, status: 'sent', audience: { $in: audiences },
      sentAt: { $gte: new Date(now.getTime() - 90 * DAY), $lte: now } }).sort({ sentAt: -1, _id: -1 }).limit(limit)
      .select('title body sentAt').lean();
    return { items: rows.map(({ _id, title, body, sentAt }) => ({ id: String(_id), title, body, sentAt })) };
  }

  return {
    prepareImmediate, deliver, runDue, start,
    async create(gymId, { title, body, audience, sendAt }) {
      const now = clock();
      const when = sendAt ? new Date(sendAt) : now;
      const delay = when - now;
      if (!Number.isFinite(delay) || delay < 0 || delay > 60 * DAY) fail('VALIDATION_ERROR');
      const fields = { title, body, audience, sendAt: when };
      if (delay <= MINUTE) return deliver(await prepareImmediate(gymId, fields));
      return dto(await Announcement.create({ gymId, ...fields, status: 'scheduled' }));
    },
    async list(gymId) {
      const rows = await Announcement.find({ gymId }).sort({ createdAt: -1, _id: -1 }).limit(50).lean();
      return { items: rows.map(dto) };
    },
    async cancel(gymId, id) {
      const row = await Announcement.findOneAndUpdate({ _id: id, gymId, status: 'scheduled' },
        { $set: { status: 'cancelled' } }, { returnDocument: 'after' }).lean();
      if (!row) {
        if (await Announcement.exists({ _id: id, gymId })) fail('ANNOUNCEMENT_NOT_SCHEDULED');
        fail('NOT_FOUND');
      }
      return dto(row);
    },
    async forMember(member) {
      const now = clock();
      const { day } = await gymCalendar(Gym, member.gymId, now);
      const audiences = ['everyone', 'members'];
      if (await MemberSubscription.exists({ ...activeOn(member.gymId, day), memberId: member._id })) audiences.push('active_members');
      return feed(member.gymId, audiences, now, 30);
    },
    forTrainer(gymId, limit = 30) {
      return feed(gymId, ['everyone', 'trainers'], clock(), limit);
    },
  };
}
module.exports = { createAnnouncementService };
