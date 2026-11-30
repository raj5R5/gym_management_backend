const { Types } = require('mongoose');
const { gymCalendar } = require('../gymDashboard/dashboard.period');
const { photoFields } = require('../memberPhotos/photo.dto');
const { classify } = require('../memberOverview/overview.service');
const { objectId } = require('../gyms/gym.validation');
const { checkIn, visitListQuery } = require('./visit.validation');

const DAY = 86_400_000;
// A member can check in again 6 hours after the last check-in.
const CHECK_IN_GAP_MS = 6 * 60 * 60 * 1000;
function fail(code, details) {
  const error = new Error('Visit operation failed.'); error.code = code;
  if (details) error.details = details;
  throw error;
}
function parse(schema, value) { const result = schema.safeParse(value); if (!result.success) fail('VALIDATION_ERROR'); return result.data; }
const label = (date) => date.toISOString().slice(0, 10);
function memberDto(member) {
  return { ...photoFields(member), id: String(member._id), memberCode: member.memberCode,
    firstName: member.firstName, lastName: member.lastName, phone: member.phone, status: member.status };
}
function visitDto(visit) {
  return { id: String(visit._id), memberId: String(visit.memberId), visitDate: label(visit.visitDate),
    checkedInAt: visit.checkedInAt.toISOString(), method: visit.method,
    membershipState: visit.membershipState, override: visit.override };
}

function createMemberVisitService({ Holiday, Gym, MemberProfile, MemberSubscription, Payment, MemberVisit, MembershipFreeze,
  authorizationService, resolveSelfMember, clock = () => new Date() }) {
  let indexes;
  // Models never auto-index; created on first use.
  const ensureIndexes = () => (indexes ??= MemberVisit.createIndexes().catch((error) => { indexes = undefined; throw error; }));

  async function scope(auth, authorization) {
    authorizationService.requireRoles(auth, authorization, ['admin'], authorization?.gymId);
    const current = await authorizationService.requireGymAccess(auth, authorization.gymId);
    authorizationService.requireRoles(auth, current, ['admin'], authorization.gymId);
    return new Types.ObjectId(current.gymId);
  }
  async function memberFor(gymId, memberId) {
    const member = await MemberProfile.findOne({ _id: parse(objectId, memberId), gymId })
      .select('gymId memberCode firstName lastName phone status photoUrl photoPublicId photoRevision').lean();
    if (!member) fail('MEMBER_NOT_FOUND');
    return member;
  }
  async function membershipFor(gymId, memberId, day) {
    const [subs, payments] = await Promise.all([
      MemberSubscription.find({ gymId, memberId, status: { $ne: 'cancelled' } })
        .select('memberId membershipPlanId planNameSnapshot pricePaiseSnapshot startDate endDate').lean(),
      Payment.aggregate([{ $match: { gymId, memberId, status: 'succeeded' } },
        { $group: { _id: '$subscriptionId', amount: { $sum: '$amountPaise' } } }]),
    ]);
    return classify(subs, new Map(payments.map((row) => [String(row._id), row.amount])), day);
  }

  /** The latest visit, for "already checked in" answers. */
  const latestVisit = (gymId, memberId) => MemberVisit.findOne({ gymId, memberId }).sort({ checkedInAt: -1, _id: -1 }).lean();

  /**
   * Records a visit, at most one per member every 6 hours. The 6-hour slot is
   * claimed on the member record first, so two quick scans cannot both count.
   */
  async function record({ gymId, member, recordedByUserId, method, override, self = false }) {
    const now = clock();
    const calendar = await gymCalendar(Gym, gymId, now);
    if (self) {
      const closure = await Holiday.findOne({ gymId, status: 'active', startDate: { $lte: calendar.day },
        endDate: { $gte: calendar.day } }).select('title endDate').lean();
      if (closure) fail('GYM_CLOSED_TODAY', { title: closure.title, endDate: label(closure.endDate) });
    }
    const overview = await membershipFor(gymId, member._id, calendar.day);
    const freeze = overview.membership?.state === 'active' && MembershipFreeze
      ? await MembershipFreeze.findOne({ gymId, subscriptionId: overview.membership.subscriptionId, status: 'scheduled',
        startDate: { $lte: calendar.day }, endDate: { $gt: calendar.day } }).select('endDate').lean()
      : null;
    // A frozen membership is paused: entering needs the same explicit override.
    const state = freeze ? 'frozen' : overview.membership?.state ?? 'none';
    const result = { member: memberDto(member), membership: overview.membership, balancePaise: overview.balancePaise };
    const nextAfter = (at) => new Date(at.getTime() + CHECK_IN_GAP_MS).toISOString();
    async function tooSoon() {
      // A check-in that won the slot a moment ago may still be saving its visit.
      let latest = await latestVisit(gymId, member._id);
      for (let wait = 0; wait < 20; wait += 1) {
        const claim = (await MemberProfile.findOne({ _id: member._id, gymId }).select('lastCheckInAt').lean())?.lastCheckInAt;
        if (!claim || (latest && latest.checkedInAt.getTime() >= claim.getTime())) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
        latest = await latestVisit(gymId, member._id);
      }
      if (self) {
        const last = latest?.checkedInAt ?? member.lastCheckInAt ?? now;
        fail('CHECK_IN_TOO_SOON', { lastCheckInAt: last.toISOString(), nextCheckInAt: nextAfter(last) });
      }
      return { ...result, visit: latest ? visitDto(latest) : null, alreadyCheckedIn: true,
        nextCheckInAt: latest ? nextAfter(latest.checkedInAt) : null };
    }
    // Already checked in within 6 hours: say so before judging the membership,
    // so a rescan after an owner override is not refused as expired.
    const fresh = await MemberProfile.findOne({ _id: member._id, gymId }).select('lastCheckInAt').lean();
    if (fresh?.lastCheckInAt && now.getTime() - fresh.lastCheckInAt.getTime() < CHECK_IN_GAP_MS) return tooSoon();
    // Records from before the 6-hour rule: their latest visit decides.
    if (!fresh?.lastCheckInAt) {
      const latest = await latestVisit(gymId, member._id);
      if (latest && now.getTime() - latest.checkedInAt.getTime() < CHECK_IN_GAP_MS) return tooSoon();
    }
    if (state !== 'active' && (self || !override)) {
      fail('MEMBERSHIP_NOT_ACTIVE', { membershipState: state, planName: overview.membership?.planName ?? null,
        endDate: overview.membership?.endDate ?? null,
        ...(freeze ? { frozenUntil: freeze.endDate.toISOString().slice(0, 10) } : {}) });
    }
    const claimed = await MemberProfile.findOneAndUpdate({ _id: member._id, gymId,
      $or: [{ lastCheckInAt: { $exists: false } }, { lastCheckInAt: { $lte: new Date(now.getTime() - CHECK_IN_GAP_MS) } }] },
    { $set: { lastCheckInAt: now } }, { projection: { lastCheckInAt: 1 } }).lean();
    if (!claimed) return tooSoon();
    try {
      await ensureIndexes();
      const visit = await MemberVisit.create({ gymId, memberId: member._id, recordedByUserId,
        visitDate: calendar.day, checkedInAt: now, method, membershipState: state, override: state !== 'active' });
      return { ...result, visit: visitDto(visit.toObject()), alreadyCheckedIn: false, nextCheckInAt: nextAfter(now) };
    } catch (error) {
      // Give the slot back so a failed save does not lock the member out.
      await MemberProfile.updateOne({ _id: member._id, lastCheckInAt: now },
        claimed.lastCheckInAt ? { $set: { lastCheckInAt: claimed.lastCheckInAt } } : { $unset: { lastCheckInAt: '' } });
      throw error;
    }
  }

  return {
    async checkIn(auth, authorization, input) {
      const gymId = await scope(auth, authorization);
      const data = parse(checkIn, input);
      const member = await memberFor(gymId, data.memberId);
      if (member.status !== 'active') fail('MEMBER_NOT_ACTIVE');
      return record({ gymId, member, recordedByUserId: auth.user._id, method: data.method, override: data.override });
    },

    /**
     * A member scans the gym's QR. The code picks the gym; the signed-in
     * person must be an active member there with an active membership.
     */
    async checkInSelf(auth, code) {
      const gym = await Gym.findOne({ checkInCode: code, status: 'active' }).select('_id name').lean();
      if (!gym) fail('GYM_QR_NOT_RECOGNISED');
      // This person's real access to that gym, then their own member record there.
      let member;
      try {
        const access = await authorizationService.requireGymAccess(auth, String(gym._id));
        member = await resolveSelfMember(auth, access);
      } catch (error) {
        if (error.code === 'FORBIDDEN') fail('NOT_A_MEMBER_HERE');
        throw error;
      }
      const result = await record({ gymId: gym._id, member, recordedByUserId: auth.user._id, method: 'qr', override: false,
        self: true });
      return { ...result, gymName: gym.name };
    },

    async today(auth, authorization, query) {
      const gymId = await scope(auth, authorization);
      const { page, limit } = parse(visitListQuery, query);
      const calendar = await gymCalendar(Gym, gymId, clock());
      const filter = { gymId, visitDate: calendar.day };
      const [visits, total, overrides] = await Promise.all([
        MemberVisit.find(filter).sort({ checkedInAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        MemberVisit.countDocuments(filter),
        MemberVisit.countDocuments({ ...filter, override: true }),
      ]);
      const members = new Map((await MemberProfile.find({ gymId, _id: { $in: visits.map((visit) => visit.memberId) } })
        .select('gymId memberCode firstName lastName phone status photoUrl photoPublicId photoRevision').lean())
        .map((member) => [String(member._id), member]));
      return { date: calendar.label, timezone: calendar.timezone, total, overrides,
        data: visits.filter((visit) => members.has(String(visit.memberId)))
          .map((visit) => ({ visit: visitDto(visit), member: memberDto(members.get(String(visit.memberId))) })),
        pagination: { page, limit, total } };
    },

    async memberHistory(auth, authorization, memberId, query) {
      const gymId = await scope(auth, authorization);
      const { page, limit } = parse(visitListQuery, query);
      const member = await memberFor(gymId, memberId);
      const calendar = await gymCalendar(Gym, gymId, clock());
      const since = new Date(calendar.day.getTime() - 29 * DAY);
      const filter = { gymId, memberId: member._id };
      const [visits, total, last30Days, latest] = await Promise.all([
        MemberVisit.find(filter).sort({ checkedInAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        MemberVisit.countDocuments(filter),
        MemberVisit.countDocuments({ ...filter, visitDate: { $gte: since, $lte: calendar.day } }),
        MemberVisit.findOne(filter).sort({ visitDate: -1 }).select('visitDate').lean(),
      ]);
      return { memberId: String(member._id), today: calendar.label, visitsLast30Days: last30Days,
        lastVisitDate: latest ? label(latest.visitDate) : null,
        daysSinceLastVisit: latest ? Math.round((calendar.day - latest.visitDate) / DAY) : null,
        data: visits.map(visitDto), pagination: { page, limit, total } };
    },
  };
}
module.exports = { createMemberVisitService };
