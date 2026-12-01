const { requireAdultMember } = require('../members/member.age');
const { gymCalendar } = require('../gymDashboard/dashboard.period');

/**
 * Links the member and trainer records a gym made for this phone number to
 * the account with that verified phone number. A record is
 * linked only when nobody holds it yet; an existing link is never replaced.
 */
function createProfileLinker({ UserAccount, GymAccess, Gym, MemberProfile, TrainerProfile, logger }) {
  async function adult(member, gymId) {
    if (!member.dateOfBirth) return true;
    try { requireAdultMember(member.dateOfBirth, (await gymCalendar(Gym, gymId)).label); return true; }
    catch { return false; }
  }

  async function linkOne(userId, gymId, role, Profile, profileId, phoneVerifiedAt) {
    const session = await UserAccount.db.startSession();
    try {
      let linked = false;
      await session.withTransaction(async () => {
        linked = false;
        // Someone already working in this gym keeps the access they have.
        if (await GymAccess.exists({ userId, gymId }).session(session)) return;
        // The account proved this phone number by SMS, so the member record's phone is verified too.
        const set = role === 'member' && phoneVerifiedAt ? { userId, phoneVerifiedAt } : { userId };
        const taken = await Profile.updateOne({ _id: profileId, gymId, status: 'active', userId: { $exists: false } },
          { $set: set }, { session, overwriteImmutable: true });
        if (taken.modifiedCount !== 1) return;
        await GymAccess.create([{ userId, gymId, role, status: 'active' }], { session });
        linked = true;
      }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
      return linked;
    } catch (error) {
      // A race lost to another link is not an error for the person signing in.
      if (error.code === 11000) return false;
      throw error;
    } finally { await session.endSession(); }
  }

  /** Returns the gyms newly linked, as { gymId, gymName, role }. */
  async function linkForPhone(userId) {
    const user = await UserAccount.findById(userId).lean();
    if (!user?.phoneKey || !user.phoneVerifiedAt || user.status !== 'active') return [];
    const [members, trainers] = await Promise.all([
      MemberProfile.find({ phoneKey: user.phoneKey, status: 'active', userId: { $exists: false } })
        .select('_id gymId dateOfBirth').limit(20).lean(),
      TrainerProfile.find({ phoneKey: user.phoneKey, status: 'active', userId: { $exists: false } })
        .select('_id gymId').limit(20).lean(),
    ]);
    const gymIds = [...new Set([...members, ...trainers].map((row) => String(row.gymId)))];
    const gyms = new Map((await Gym.find({ _id: { $in: gymIds }, status: 'active' }).select('name').lean())
      .map((gym) => [String(gym._id), gym.name]));
    const linked = [];
    for (const trainer of trainers) {
      if (!gyms.has(String(trainer.gymId))) continue;
      if (await linkOne(user._id, trainer.gymId, 'trainer', TrainerProfile, trainer._id)) {
        linked.push({ gymId: String(trainer.gymId), gymName: gyms.get(String(trainer.gymId)), role: 'trainer' });
      }
    }
    for (const member of members) {
      // Under-18 members stay unlinked until guardian consent is supported.
      if (!gyms.has(String(member.gymId)) || !await adult(member, member.gymId)) continue;
      if (await linkOne(user._id, member.gymId, 'member', MemberProfile, member._id, user.phoneVerifiedAt)) {
        linked.push({ gymId: String(member.gymId), gymName: gyms.get(String(member.gymId)), role: 'member' });
      }
    }
    if (linked.length) logger?.info({ userId: String(user._id), linked: linked.length }, 'Profiles linked by phone');
    return linked;
  }

  return { linkForPhone, linkOne };
}

module.exports = { createProfileLinker };
