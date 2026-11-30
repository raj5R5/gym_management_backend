const { gymCalendar } = require('../gymDashboard/dashboard.period');
const { claimSlot, releaseSlot, nextAfter, requireOpenDay } = require('../memberVisits/checkIn');

const DAY = 86_400_000;
const label = (date) => date.toISOString().slice(0, 10);
const since = (today, days) => new Date(today.getTime() - (days - 1) * DAY);
function fail(code, details) { throw Object.assign(new Error('Trainer visit operation failed.'), { code, details }); }
function visitDto(visit) {
  return { id: String(visit._id), checkedInAt: visit.checkedInAt.toISOString(), visitDate: label(visit.visitDate) };
}

function createTrainerVisitService({ Gym, TrainerProfile, TrainerVisit, Holiday, announcements, authorizationService,
  clock = () => new Date() }) {
  async function scope(auth, authorization, role) {
    authorizationService.requireRoles(auth, authorization, [role], authorization?.gymId);
    const current = await authorizationService.requireGymAccess(auth, authorization.gymId);
    authorizationService.requireRoles(auth, current, [role], authorization.gymId);
    return current.gymId;
  }
  async function self(auth, authorization) {
    const gymId = await scope(auth, authorization, 'trainer');
    const profiles = await TrainerProfile.find({ gymId, userId: auth.user._id, status: 'active' })
      .select('gymId').limit(2).lean();
    if (profiles.length !== 1) fail('FORBIDDEN');
    return profiles[0];
  }

  return {
    async checkIn(auth, authorization) {
      const trainer = await self(auth, authorization);
      const { gymId } = trainer;
      const now = clock();
      const calendar = await gymCalendar(Gym, gymId, now);
      await requireOpenDay(Holiday, gymId, calendar.day);
      const filter = { _id: trainer._id, gymId, userId: auth.user._id, status: 'active' };
      const claim = await claimSlot(TrainerProfile, filter, now);
      if (!claim) {
        const current = await TrainerProfile.findOne(filter).select('lastCheckInAt').lean();
        if (!current) fail('FORBIDDEN');
        const last = current.lastCheckInAt;
        if (!last) return this.checkIn(auth, authorization); // The competing insert rolled back.
        fail('CHECK_IN_TOO_SOON', { lastCheckInAt: last.toISOString(), nextCheckInAt: nextAfter(last) });
      }
      try {
        const visit = await TrainerVisit.create({ gymId, trainerId: trainer._id, userId: auth.user._id,
          visitDate: calendar.day, checkedInAt: now, method: 'qr' });
        return { visit: { ...visitDto(visit), method: visit.method }, nextCheckInAt: nextAfter(now) };
      } catch (error) {
        await releaseSlot(TrainerProfile, trainer._id, now, claim.lastCheckInAt);
        throw error;
      }
    },
    async home(auth, authorization) {
      const trainer = await self(auth, authorization);
      const { gymId } = trainer;
      const { day, label: today } = await gymCalendar(Gym, gymId, clock());
      const filter = { gymId, trainerId: trainer._id };
      const [gym, days, last, holidays, feed] = await Promise.all([
        Gym.findById(gymId).select('name').lean(),
        TrainerVisit.distinct('visitDate', { ...filter, visitDate: { $gte: since(day, 140), $lte: day } }),
        TrainerVisit.findOne(filter).sort({ checkedInAt: -1 }).select('checkedInAt').lean(),
        Holiday.find({ gymId, status: 'active', startDate: { $lte: new Date(day.getTime() + 30 * DAY) },
          endDate: { $gte: new Date(day.getTime() - 140 * DAY) } }).select('title startDate endDate').sort({ startDate: 1 }).lean(),
        announcements.forTrainer(gymId, 3),
      ]);
      const calendarDays = days.map(label).sort().reverse();
      return { today, gym: { name: gym.name }, visits: { calendarDays,
        thisMonth: calendarDays.filter((date) => date.startsWith(today.slice(0, 7))).length,
        lastCheckInAt: last?.checkedInAt.toISOString() ?? null, nextCheckInAt: last ? nextAfter(last.checkedInAt) : null },
      holidays: holidays.map((row) => ({ title: row.title, startDate: label(row.startDate), endDate: label(row.endDate) })),
      announcements: feed.items };
    },
    async trainerAnnouncements(auth, authorization) {
      const trainer = await self(auth, authorization);
      return announcements.forTrainer(trainer.gymId);
    },
    async history(auth, authorization, trainerId, days) {
      const gymId = await scope(auth, authorization, 'admin');
      if (!await TrainerProfile.exists({ _id: trainerId, gymId })) fail('TRAINER_NOT_FOUND');
      const { day } = await gymCalendar(Gym, gymId, clock());
      const visits = await TrainerVisit.find({ gymId, trainerId, visitDate: { $gte: since(day, days), $lte: day } })
        .sort({ checkedInAt: -1, _id: -1 }).select('visitDate checkedInAt').lean();
      return { items: visits.map(visitDto), days };
    },
  };
}
module.exports = { createTrainerVisitService };
