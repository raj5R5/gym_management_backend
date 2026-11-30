const { personName } = require('../members/member.name');

const SEND_FROM_HOUR = 9;
const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;
const rupees = (paise) => `₹${Math.round(paise / 100).toLocaleString('en-IN')}`;
function localHour(now, timezone) {
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone: timezone || 'UTC', hour: 'numeric', hourCycle: 'h23' })
    .format(now);
  return Number(hour);
}

/** The owner's one-line morning summary, or null when nothing needs attention. */
function ownerSummary(items) {
  const count = (kind) => items.filter((item) => item.kind === kind).length;
  const dues = items.filter((item) => item.kind === 'dues').reduce((sum, item) => sum + (item.amountPaise ?? 0), 0);
  const parts = [
    count('expiring') && plural(count('expiring'), 'membership ends soon', 'memberships end soon'),
    count('expired') && plural(count('expired'), 'expired recently', 'expired recently'),
    dues && `${rupees(dues)} to collect`,
    count('join') && plural(count('join'), 'join request', 'join requests'),
    count('claim') && plural(count('claim'), 'UPI payment to check', 'UPI payments to check'),
    count('followup') && plural(count('followup'), 'enquiry follow-up', 'enquiry follow-ups'),
    count('birthday') && plural(count('birthday'), 'birthday', 'birthdays'),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : null;
}

/** What a member hears about their own plan today, or null. */
function memberReminder(item) {
  if (item.kind === 'expiring' && item.daysLeft === 3) return `Your ${item.planName} membership ends in 3 days. Renew at the front desk to keep training.`;
  if (item.kind === 'expiring' && item.daysLeft === 1) return `Your ${item.planName} membership ends today. Renew to keep checking in.`;
  if (item.kind === 'expired' && item.daysSinceExpiry === 0) return `Your ${item.planName} membership has ended. Renew at the front desk to keep training.`;
  return null;
}

/**
 * Once a day, from 9 AM gym-local time: owners get one summary of what needs
 * attention, and members whose plan is ending get a reminder. A gym's day is
 * claimed before sending, so a restart or a second check never sends twice.
 */
function createDailyPush({ Gym, GymAccess, UserAccount, MemberProfile, DailyPushRun, notificationService,
  pushService, trainerPush, logger, clock = () => new Date() }) {
  async function claim(gymId, day) {
    try { await DailyPushRun.create({ gymId, day, sentAt: clock() }); return true; }
    catch (error) { if (error.code === 11000) return false; throw error; }
  }

  async function runGym(gym) {
    const owners = await GymAccess.find({ gymId: gym._id, role: 'admin', status: 'active' }).select('userId').lean();
    const owner = owners.length ? await UserAccount.findOne({ _id: { $in: owners.map((row) => row.userId) }, status: 'active' }).lean() : null;
    // What the owner's notification centre lists today, read by the server itself.
    const { calendar, list: items, trainerExpiries } = await notificationService.dailyItemsForGym(gym._id);
    if (trainerExpiries.length) {
      try { await trainerPush.sendDaily(gym, calendar.day, trainerExpiries); }
      catch { logger?.warn({ gymId: String(gym._id) }, 'Daily trainer push failed'); }
    }
    if (!owner) return;
    const summary = ownerSummary(items);
    if (summary) {
      await pushService.sendToUsers(owners.map((row) => row.userId), { title: `Today at ${gym.name}`, body: summary,
        data: { kind: 'daily', route: '/home/notifications' } });
    }
    const reminders = items.map((item) => ({ item, text: memberReminder(item) })).filter((row) => row.text && row.item.member);
    if (!reminders.length) return;
    const members = new Map((await MemberProfile.find({ gymId: gym._id, _id: { $in: reminders.map((row) => row.item.member.id) },
      userId: { $exists: true } }).select('userId firstName lastName').lean()).map((member) => [String(member._id), member]));
    for (const { item, text } of reminders) {
      const member = members.get(item.member.id);
      if (!member) continue;
      await pushService.sendToUsers([member.userId], { title: `Hi ${personName({ firstName: member.firstName })}`,
        body: text, data: { kind: 'membership', route: '/home', gymId: String(gym._id) } });
    }
  }

  /** Sends today's summaries for every gym where it is 9 AM or later and none went yet. */
  async function runDue() {
    if (!pushService.enabled) return 0;
    const now = clock();
    let sent = 0;
    const gyms = await Gym.find({ status: 'active' }).select('_id name settings.timezone').lean();
    for (const gym of gyms) {
      const timezone = gym.settings?.timezone || 'UTC';
      if (localHour(now, timezone) < SEND_FROM_HOUR) continue;
      const day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone }).format(now);
      if (!await claim(gym._id, day)) continue;
      try { await runGym(gym); sent += 1; }
      catch { logger?.warn({ gymId: String(gym._id) }, 'Daily push failed'); }
    }
    return sent;
  }

  /** Checks every 15 minutes while the server runs. */
  function start(everyMs = 15 * 60 * 1000) {
    const timer = setInterval(() => { runDue().catch(() => logger?.warn('Daily push check failed')); }, everyMs);
    timer.unref?.();
    runDue().catch(() => logger?.warn('Daily push check failed'));
    return () => clearInterval(timer);
  }

  return { runDue, start };
}

module.exports = { createDailyPush, ownerSummary, memberReminder };
