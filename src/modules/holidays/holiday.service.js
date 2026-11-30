const { gymCalendar } = require('../gymDashboard/dashboard.period');
const { addDays, daysBetween } = require('../memberAdjustments/adjustment.service');

const label = (date) => date.toISOString().slice(0, 10);
const shortDate = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
function fail(code) { throw Object.assign(new Error('Holiday operation failed.'), { code }); }
function dto(row) {
  return { id: String(row._id), title: row.title, startDate: label(row.startDate), endDate: label(row.endDate),
    days: row.days, extendPlans: row.extendPlans, extendedCount: row.extendedCount, status: row.status, createdAt: row.createdAt };
}

function createHolidayService({ Holiday, HolidayExtension, Gym, MemberSubscription, announcements, clock = () => new Date() }) {
  async function extend(holiday, session) {
    const { gymId, startDate, endDate } = holiday;
    // Holiday end is inclusive. Subscription end is the first day outside the plan.
    const until = addDays(endDate, 1);
    const subscriptions = await MemberSubscription.find({ gymId, status: 'active',
      startDate: { $lt: until }, endDate: { $gt: startDate } }).select('startDate endDate').session(session).lean();
    for (const sub of subscriptions) {
      const days = daysBetween(Math.max(startDate, sub.startDate), Math.min(until, sub.endDate));
      const result = await MemberSubscription.updateOne({ _id: sub._id, gymId, endDate: sub.endDate, status: 'active' },
        { $set: { endDate: addDays(sub.endDate, days) }, $inc: { holidayDays: days } },
        { session, runValidators: true, membershipAdjustment: true });
      if (result.modifiedCount !== 1) fail('ADJUSTMENT_CONFLICT');
      await HolidayExtension.create([{ gymId, holidayId: holiday._id, subscriptionId: sub._id, days }], { session });
    }
    return subscriptions.length;
  }

  return {
    async list(gymId) {
      const { day } = await gymCalendar(Gym, gymId, clock());
      const rows = await Holiday.find({ gymId, status: 'active', endDate: { $gte: addDays(day, -90) } })
        .sort({ startDate: 1, _id: 1 }).lean();
      return { items: rows.map(dto) };
    },
    async create(gymId, input) {
      const startDate = new Date(input.startDate), endDate = new Date(input.endDate);
      const days = daysBetween(startDate, endDate) + 1;
      if (days < 1 || days > 31) fail('VALIDATION_ERROR');
      const session = await Holiday.db.startSession();
      let result;
      try {
        result = await session.withTransaction(async () => {
          // Serialize range checks on one gym, including two inserts into an empty holiday calendar.
          const locked = await Gym.updateOne({ _id: gymId, status: 'active' }, { $inc: { __v: 1 } }, { session, timestamps: false });
          if (!locked.matchedCount) fail('FORBIDDEN');
          const { day } = await gymCalendar(Gym, gymId, clock(), session);
          if (startDate < day) fail('VALIDATION_ERROR');
          if (await Holiday.exists({ gymId, status: 'active', startDate: { $lte: endDate }, endDate: { $gte: startDate } })
            .session(session)) fail('HOLIDAY_OVERLAPS');
          const row = new Holiday({ gymId, title: input.title, startDate, endDate, days, extendPlans: input.extendPlans });
          if (input.extendPlans) row.extendedCount = await extend(row, session);
          await row.save({ session });
          let notice;
          if (input.announce) {
            const from = shortDate.format(startDate), to = shortDate.format(endDate);
            notice = await announcements.prepareImmediate(gymId, { title: `Gym closed: ${row.title}`, audience: 'everyone',
              body: days === 1 ? `We are closed on ${from}.` : `We are closed from ${from} to ${to}.` }, session);
          }
          return { holiday: dto(row), notice };
        });
      } catch (error) {
        if (error.code === 20 || error.originalError?.code === 20) fail('SUBSCRIPTION_STORAGE_UNAVAILABLE');
        throw error;
      } finally { await session.endSession(); }
      if (result.notice) await announcements.deliver(result.notice);
      return result.holiday;
    },
    async cancel(gymId, id) {
      const { day } = await gymCalendar(Gym, gymId, clock());
      const row = await Holiday.findOneAndUpdate({ _id: id, gymId, status: 'active', extendedCount: 0, startDate: { $gt: day } },
        { $set: { status: 'cancelled' } }, { returnDocument: 'after' }).lean();
      if (row) return dto(row);
      const existing = await Holiday.findOne({ _id: id, gymId }).lean();
      if (!existing) fail('NOT_FOUND');
      if (existing.extendedCount) fail('HOLIDAY_PLANS_EXTENDED');
      if (existing.startDate <= day) fail('HOLIDAY_STARTED');
      return dto(existing);
    },
  };
}
module.exports = { createHolidayService };
