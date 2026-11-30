const { personName } = require('../members/member.name');
const { Types } = require('mongoose');
const { matches, nextBirthday } = require('../memberOverview/overview.service');
const { OPEN } = require('../leads/lead.model');

// Expired memberships are flagged for this many days, then they live in the Expired list.
const RECENTLY_EXPIRED_DAYS = 7;
const MAX_ITEMS = 300;

const label = (date) => date.toISOString().slice(0, 10);
const name = (member) => personName(member).trim();

/**
 * The owner's notification centre: what needs attention in the gym today,
 * built from live data each time. Each item has a stable `key`; it is unread
 * until the owner has opened the centre while that key was listed.
 */
// Access is checked by overviewService.allRows, which every request calls first.
function createNotificationService({ overviewService, Lead, PaymentClaim, MemberProfile, NotificationSeen, JoinRequest,
  clock = () => new Date() }) {
  async function items(auth, authorization) {
    const { calendar, list } = await gymItems(await overviewService.allRows(auth, authorization), authorization.gymId);
    return { calendar, list: list.slice(0, MAX_ITEMS) };
  }
  async function gymItems({ calendar, rows }, gymIdText) {
    const gymId = new Types.ObjectId(String(gymIdText));
    const today = calendar.day;
    const list = [];
    for (const row of rows) {
      const { member, membership } = row;
      const who = { id: member.id, name: name(member), memberCode: member.memberCode, phone: member.phone };
      if (member.status !== 'active') continue;
      if (matches(row, 'expiring')) {
        const days = membership.daysLeft;
        list.push({ key: `expiring:${membership.subscriptionId}`, kind: 'expiring', severity: days <= 2 ? 'high' : 'medium',
          title: `${who.name}'s ${membership.planName} ${days <= 1 ? 'ends today' : `ends in ${days} days`}`,
          detail: 'Remind them to renew.', date: membership.endDate, member: who,
          subscriptionId: membership.subscriptionId, planName: membership.planName, daysLeft: days });
      } else if (membership?.state === 'expired' && membership.daysSinceExpiry <= RECENTLY_EXPIRED_DAYS) {
        const ago = membership.daysSinceExpiry;
        list.push({ key: `expired:${membership.subscriptionId}`, kind: 'expired', severity: 'high',
          title: `${who.name}'s ${membership.planName} expired ${ago <= 0 ? 'today' : ago === 1 ? 'yesterday' : `${ago} days ago`}`,
          detail: 'Renew to keep them training.', date: membership.endDate, member: who,
          subscriptionId: membership.subscriptionId, planName: membership.planName, daysSinceExpiry: ago });
      }
      if (row.balancePaise > 0) {
        list.push({ key: `dues:${member.id}:${row.balancePaise}`, kind: 'dues', severity: 'high',
          title: `${who.name} owes money`, detail: 'Collect the balance.', amountPaise: row.balancePaise,
          date: calendar.label, member: who, subscriptionId: row.dueSubscriptionId });
      }
      if (matches(row, 'inactive')) {
        const days = row.daysSinceLastVisit;
        // Weekly buckets: an absent member resurfaces once a week, not daily.
        const bucket = days === null ? 'never' : Math.floor(days / 7);
        list.push({ key: `inactive:${member.id}:${bucket}`, kind: 'inactive', severity: 'low',
          title: days === null ? `${who.name} has not visited yet` : `${who.name} has not visited for ${days} days`,
          detail: 'Check in on them.', date: row.lastVisitDate ?? calendar.label, member: who, daysAway: days });
      }
    }
    const [birthdays, leads, claims] = await Promise.all([
      MemberProfile.find({ gymId, status: 'active', dateOfBirth: { $exists: true } })
        .select('memberCode firstName lastName phone dateOfBirth').lean(),
      Lead.find({ gymId, status: { $in: OPEN }, nextFollowUpOn: { $lte: today } })
        .select('firstName lastName phone nextFollowUpOn status').sort({ nextFollowUpOn: 1 }).limit(100).lean(),
      PaymentClaim.find({ gymId, status: 'pending' }).select('memberId amountPaise createdAt').sort({ createdAt: 1 }).limit(100).lean(),
    ]);
    for (const member of birthdays) {
      const { daysUntil } = nextBirthday(member.dateOfBirth, today);
      if (daysUntil > 1) continue;
      const who = { id: String(member._id), name: name(member), memberCode: member.memberCode, phone: member.phone };
      list.push({ key: `birthday:${who.id}:${calendar.label.slice(0, 4)}`, kind: 'birthday', severity: 'low',
        title: daysUntil === 0 ? `It's ${who.name}'s birthday today` : `${who.name}'s birthday is tomorrow`,
        detail: 'Send them a wish.', date: calendar.label, member: who });
    }
    for (const lead of leads) {
      const due = label(lead.nextFollowUpOn);
      list.push({ key: `followup:${lead._id}:${due}`, kind: 'followup', severity: due < calendar.label ? 'high' : 'medium',
        title: `Follow up with ${`${lead.firstName} ${lead.lastName ?? ''}`.trim()}`,
        detail: due < calendar.label ? `Overdue since ${due}` : 'Due today', date: due,
        lead: { id: String(lead._id), name: `${lead.firstName} ${lead.lastName ?? ''}`.trim(), phone: lead.phone } });
    }
    if (claims.length) {
      const people = new Map((await MemberProfile.find({ gymId, _id: { $in: claims.map((c) => c.memberId) } })
        .select('memberCode firstName lastName phone').lean()).map((m) => [String(m._id), m]));
      for (const claim of claims) {
        const member = people.get(String(claim.memberId));
        if (!member) continue;
        const who = { id: String(member._id), name: name(member), memberCode: member.memberCode, phone: member.phone };
        list.push({ key: `claim:${claim._id}`, kind: 'claim', severity: 'high',
          title: `${who.name} reported a UPI payment`, detail: 'Check your UPI app, then confirm or reject.',
          amountPaise: claim.amountPaise, date: label(claim.createdAt), member: who, claimId: String(claim._id) });
      }
    }
    // People asking to join from the app.
    const joins = JoinRequest ? await JoinRequest.find({ gymId, status: 'pending' }).sort({ createdAt: -1 }).limit(50).lean() : [];
    for (const join of joins) {
      list.push({ key: `join:${join._id}`, kind: 'join', severity: 'high',
        title: `${join.name} wants to join as a ${join.role}`, detail: 'Approve or reject in Join requests.',
        date: label(join.createdAt), joinRequestId: String(join._id) });
    }
    const rank = { high: 0, medium: 1, low: 2 };
    list.sort((a, b) => rank[a.severity] - rank[b.severity] || a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title));
    return { calendar, list };
  }

  async function seen(auth, authorization) {
    const record = await NotificationSeen.findOne({ gymId: authorization.gymId, userId: auth.user._id }).lean();
    return new Set(record?.seenKeys ?? []);
  }

  return {
    async list(auth, authorization) {
      const { calendar, list } = await items(auth, authorization);
      const known = await seen(auth, authorization);
      const data = list.map((item) => ({ ...item, unread: !known.has(item.key) }));
      const counts = {};
      for (const item of data) counts[item.kind] = (counts[item.kind] ?? 0) + 1;
      return { today: calendar.label, unread: data.filter((item) => item.unread).length, counts, data };
    },
    /** Trusted server use only (no access check): what needs attention in one gym today. */
    async itemsForGym(gymId) {
      const { list } = await gymItems(await overviewService.rowsForGym(gymId), gymId);
      return list.slice(0, MAX_ITEMS);
    },
    async dailyItemsForGym(gymId) {
      const { calendar, list } = await gymItems(await overviewService.rowsForGym(gymId), gymId);
      // Trainer reminders must include clients beyond the owner's notification centre limit.
      const trainerExpiries = list.filter((item) => (item.kind === 'expiring' && item.daysLeft === 3)
        || (item.kind === 'expired' && item.daysSinceExpiry === 0));
      return { calendar, list: list.slice(0, MAX_ITEMS), trainerExpiries };
    },
    /** Marks everything listed right now as seen. */
    async markSeen(auth, authorization) {
      const { list } = await items(auth, authorization);
      await NotificationSeen.updateOne({ gymId: authorization.gymId, userId: auth.user._id },
        { $set: { seenKeys: list.map((item) => item.key), seenAt: clock() } }, { upsert: true });
      return { unread: 0 };
    },
  };
}
module.exports = { createNotificationService, RECENTLY_EXPIRED_DAYS };
