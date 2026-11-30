const { personName } = require('../members/member.name');

function createTrainerPush({ Gym, GymAccess, UserAccount, TrainerProfile, MemberProfile, TrainerMemberAssignment,
  PtPackage, pushService, logger }) {
  // Both the linked profile and its current account/access must still be active in this gym.
  async function recipients(gymId, trainerIds) {
    const trainers = await TrainerProfile.find({ gymId, _id: { $in: trainerIds }, status: 'active', userId: { $ne: null } })
      .select('userId').lean();
    const access = await GymAccess.distinct('userId', { gymId, status: 'active', role: 'trainer',
      userId: { $in: trainers.map((row) => row.userId) } });
    const users = new Set((await UserAccount.distinct('_id', { _id: { $in: access }, status: 'active' })).map(String));
    return trainers.filter((row) => users.has(String(row.userId)));
  }

  async function newClient(gymId, trainerId, memberId) {
    const [trainers, gym, member] = await Promise.all([
      recipients(gymId, [trainerId]), Gym.findOne({ _id: gymId, status: 'active' }).select('name').lean(),
      MemberProfile.findOne({ _id: memberId, gymId }).select('firstName lastName').lean(),
    ]);
    if (trainers.length && gym && member) pushService.notify([trainers[0].userId], {
      title: gym.name, body: `New client: ${personName(member)}`, data: { kind: 'trainer_client', gymId: String(gymId) },
    });
  }

  return {
    notifyNewClient(gymId, trainerId, memberId) {
      if (pushService.enabled) newClient(gymId, trainerId, memberId).catch(() => logger?.warn('Trainer client push failed'));
    },
    async sendDaily(gym, day, expiries) {
      const clients = new Map(expiries.map((item) => [item.member.id,
        `${item.member.name} (${item.kind === 'expired' ? 'today' : '3 days'})`]));
      const filter = { gymId: gym._id, memberId: { $in: [...clients.keys()] }, status: 'active' };
      const [assignments, packages] = await Promise.all([
        TrainerMemberAssignment.find(filter).select('trainerId memberId').lean(),
        PtPackage.find({ ...filter, $or: [{ expiresOn: null }, { expiresOn: { $gt: day } }] }).select('trainerId memberId').lean(),
      ]);
      const byTrainer = new Map();
      for (const { trainerId, memberId } of [...assignments, ...packages]) {
        const key = String(trainerId);
        if (!byTrainer.has(key)) byTrainer.set(key, new Set());
        byTrainer.get(key).add(String(memberId));
      }
      const byUser = new Map();
      for (const trainer of await recipients(gym._id, [...byTrainer.keys()])) {
        const user = String(trainer.userId);
        if (!byUser.has(user)) byUser.set(user, new Set());
        for (const member of byTrainer.get(String(trainer._id))) byUser.get(user).add(member);
      }
      for (const [userId, ids] of byUser) {
        // Bound the notification payload even when many memberships expire together.
        const names = [...ids].slice(0, 4).map((id) => clients.get(id));
        if (ids.size > names.length) names.push(`+${ids.size - names.length} more`);
        const prefix = ids.size === 1 ? "1 of your clients' plans ends soon" : `${ids.size} of your clients' plans end soon`;
        await pushService.sendToUsers([userId], { title: gym.name, body: `${prefix}: ${names.join(', ')}`,
          data: { kind: 'trainer_daily', gymId: String(gym._id) } });
      }
    },
  };
}
module.exports = { createTrainerPush };
