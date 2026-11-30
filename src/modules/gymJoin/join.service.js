const { randomInt, randomBytes } = require('node:crypto');
const { Types } = require('mongoose');
const { nextMemberCode } = require('../members/member.service');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function fail(code) { const error = new Error('Join request failed.'); error.code = code; throw error; }
const newCode = () => Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
function splitName(name) {
  const parts = name.trim().split(/\s+/);
  const lastName = parts.slice(1).join(' ').slice(0, 80);
  return { firstName: parts[0].slice(0, 80), ...(lastName ? { lastName } : {}) };
}
function dto(request, gymName) {
  return { id: String(request._id), gymId: String(request.gymId), ...(gymName ? { gymName } : {}),
    role: request.role, name: request.name, phone: request.phone, status: request.status,
    createdAt: request.createdAt, decidedAt: request.decidedAt ?? null, reason: request.reason ?? null };
}

/**
 * Joining a gym: owners share a short gym code; someone signed in with a
 * verified phone asks to join as a member or trainer; the owner approves
 * (which links or creates their record) or rejects.
 */
function createJoinService({ JoinRequest, UserAccount, GymAccess, Gym, MemberProfile, TrainerProfile,
  authorizationService, linker, pushService, now = () => new Date() }) {
  async function admin(auth, authorization) {
    authorizationService.requireRoles(auth, authorization, ['admin'], authorization?.gymId);
    const scope = await authorizationService.requireGymAccess(auth, authorization.gymId);
    authorizationService.requireRoles(auth, scope, ['admin'], authorization.gymId);
    return new Types.ObjectId(scope.gymId);
  }
  async function verifiedUser(auth) {
    const user = await UserAccount.findById(auth.user._id).lean();
    if (!user || user.status !== 'active') fail('INVALID_AUTHENTICATION');
    if (!user.phoneKey || !user.phoneVerifiedAt) fail('PHONE_NOT_VERIFIED');
    return user;
  }
  async function gymByCode(code) {
    const gym = await Gym.findOne({ joinCode: code, status: 'active' }).select('name').lean();
    if (!gym) fail('GYM_CODE_NOT_FOUND');
    return gym;
  }
  async function transaction(work) {
    const session = await Gym.db.startSession();
    try { return await session.withTransaction(() => work(session), { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }); }
    finally { await session.endSession(); }
  }

  /** A member record for the joiner: theirs if the gym already typed their number in, else a new one. */
  async function memberFor(gymId, user, name, session) {
    const existing = await MemberProfile.findOne({ gymId, phoneKey: user.phoneKey }).session(session).lean();
    if (existing) {
      if (existing.userId && String(existing.userId) !== String(user._id)) fail('PHONE_BELONGS_TO_ANOTHER_MEMBER');
      if (!existing.userId) {
        await MemberProfile.updateOne({ _id: existing._id, userId: { $exists: false } }, { $set: { userId: user._id,
          ...(existing.status !== 'active' ? { status: 'active' } : {}) } }, { session, overwriteImmutable: true });
      }
      return existing._id;
    }
    const [created] = await MemberProfile.create([{ gymId, ...splitName(name), phone: user.phone, phoneKey: user.phoneKey,
      phoneVerifiedAt: user.phoneVerifiedAt, memberCode: await nextMemberCode(MemberProfile, gymId, session),
      status: 'active', userId: user._id }], { session });
    return created._id;
  }
  async function trainerFor(gymId, user, name, session) {
    const existing = await TrainerProfile.findOne({ gymId, phoneKey: user.phoneKey }).session(session).lean();
    if (existing) {
      if (existing.userId && String(existing.userId) !== String(user._id)) fail('PHONE_BELONGS_TO_ANOTHER_TRAINER');
      if (!existing.userId) await TrainerProfile.updateOne({ _id: existing._id, userId: { $exists: false } }, { $set: { userId: user._id } }, { session, overwriteImmutable: true });
      return existing._id;
    }
    const count = await TrainerProfile.countDocuments({ gymId }).session(session);
    // Trainer codes are unique: step past any code already used.
    for (let offset = 1; offset <= 20; offset += 1) {
      const trainerCode = `T${String(count + offset).padStart(4, '0')}`;
      if (await TrainerProfile.exists({ gymId, trainerCode }).session(session)) continue;
      // Trainers still need a last name; '.' is never shown (see member.name.js).
      const [created] = await TrainerProfile.create([{ gymId, lastName: '.', ...splitName(name), phone: user.phone, trainerCode,
        status: 'active', userId: user._id }], { session });
      return created._id;
    }
    return fail('TRAINER_CODE_UNAVAILABLE');
  }

  return {
    /** The gym's code, made the first time the owner asks for it. */
    async joinCode(auth, authorization) {
      const gymId = await admin(auth, authorization);
      for (let attempt = 0; attempt < 10; attempt += 1) {
        const gym = await Gym.findById(gymId).select('joinCode name').lean();
        if (gym.joinCode) return { joinCode: gym.joinCode, gymName: gym.name };
        try { await Gym.updateOne({ _id: gymId, joinCode: { $exists: false } }, { $set: { joinCode: newCode() } }); }
        catch (error) { if (error.code !== 11000) throw error; }
      }
      return fail('GYM_CODE_UNAVAILABLE');
    },
    /** The gym's check-in QR: made on first use; the QR text is muscledesk://gym/<code>. */
    async checkInQr(auth, authorization, { reset = false } = {}) {
      const gymId = await admin(auth, authorization);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const gym = await Gym.findById(gymId).select('+checkInCode name joinCode').lean();
        if (gym.checkInCode && !reset) {
          return { qr: `muscledesk://gym/${gym.checkInCode}`, gymName: gym.name, joinCode: gym.joinCode ?? null };
        }
        const next = randomBytes(24).toString('base64url');
        try {
          await Gym.updateOne({ _id: gymId, ...(reset ? {} : { checkInCode: { $exists: false } }) }, { $set: { checkInCode: next } });
          reset = false;
        } catch (error) { if (error.code !== 11000) throw error; }
      }
      return fail('GYM_CODE_UNAVAILABLE');
    },
    /** Someone not yet in the gym scanned its QR: the gym and its join code. */
    async lookupQr(auth, checkInCode) {
      await verifiedUser(auth);
      const gym = await Gym.findOne({ checkInCode, status: 'active' }).select('name joinCode').lean();
      if (!gym) fail('GYM_QR_NOT_RECOGNISED');
      // Make the join code if the owner never opened it, so the QR always works for joining.
      let { joinCode } = gym;
      for (let attempt = 0; !joinCode && attempt < 10; attempt += 1) {
        try { await Gym.updateOne({ _id: gym._id, joinCode: { $exists: false } }, { $set: { joinCode: newCode() } }); }
        catch (error) { if (error.code !== 11000) throw error; }
        joinCode = (await Gym.findById(gym._id).select('joinCode').lean()).joinCode;
      }
      return { gymName: gym.name, joinCode };
    },
    /** Shows which gym a code belongs to before asking to join. */
    async lookup(auth, code) {
      await verifiedUser(auth);
      const gym = await gymByCode(code);
      return { gymName: gym.name };
    },
    async request(auth, { gymCode, role, name }) {
      const user = await verifiedUser(auth);
      const gym = await gymByCode(gymCode);
      if (await GymAccess.exists({ userId: user._id, gymId: gym._id })) fail('ALREADY_IN_GYM');
      // If the gym already added this number, link straight away.
      const linked = await linker.linkForPhone(user._id);
      if (linked.some((item) => item.gymId === String(gym._id))) return { status: 'linked', gymName: gym.name, linked };
      try {
        const created = await JoinRequest.create({ gymId: gym._id, userId: user._id, role, name, phone: user.phone });
        pushService?.notifyOwners(gym._id, { title: gym.name, body: `${name} wants to join as a ${role}`,
          data: { kind: 'join', route: '/home/more/join-requests' } });
        return { status: 'pending', request: dto(created.toObject(), gym.name) };
      } catch (error) {
        if (error.code === 11000) fail('JOIN_REQUEST_PENDING');
        throw error;
      }
    },
    async mine(auth) {
      const rows = await JoinRequest.find({ userId: auth.user._id }).sort({ createdAt: -1 }).limit(20).lean();
      const names = new Map((await Gym.find({ _id: { $in: rows.map((row) => row.gymId) } }).select('name').lean())
        .map((gym) => [String(gym._id), gym.name]));
      return rows.map((row) => dto(row, names.get(String(row.gymId))));
    },
    async cancel(auth, requestId) {
      const updated = await JoinRequest.findOneAndUpdate({ _id: requestId, userId: auth.user._id, status: 'pending' },
        { $set: { status: 'cancelled', decidedAt: now() } }, { returnDocument: 'after' }).lean();
      if (!updated) fail('JOIN_REQUEST_NOT_FOUND');
      return dto(updated);
    },
    async list(auth, authorization, status = 'pending') {
      const gymId = await admin(auth, authorization);
      const rows = await JoinRequest.find({ gymId, status }).sort({ createdAt: -1 }).limit(100).lean();
      return rows.map((row) => dto(row));
    },
    async approve(auth, authorization, requestId) {
      const gymId = await admin(auth, authorization);
      let askerId;
      const result = await transaction(async (session) => {
        const request = await JoinRequest.findOne({ _id: requestId, gymId, status: 'pending' }).session(session).lean();
        if (!request) fail('JOIN_REQUEST_NOT_FOUND');
        askerId = request.userId;
        const user = await UserAccount.findById(request.userId).session(session).lean();
        if (!user || user.status !== 'active' || !user.phoneKey) fail('JOIN_REQUEST_ACCOUNT_UNAVAILABLE');
        if (await GymAccess.exists({ userId: user._id, gymId }).session(session)) fail('ALREADY_IN_GYM');
        const link = request.role === 'member'
          ? { memberId: await memberFor(gymId, user, request.name, session) }
          : { trainerId: await trainerFor(gymId, user, request.name, session) };
        await GymAccess.create([{ userId: user._id, gymId, role: request.role, status: 'active' }], { session });
        const updated = await JoinRequest.findOneAndUpdate({ _id: request._id, status: 'pending' },
          { $set: { status: 'approved', decidedAt: now(), decidedByUserId: auth.user._id, ...link } },
          { session, returnDocument: 'after' }).lean();
        if (!updated) fail('JOIN_REQUEST_NOT_FOUND');
        return { ...dto(updated), ...(link.memberId ? { memberId: String(link.memberId) } : { trainerId: String(link.trainerId) }) };
      });
      // Told only after the approval is saved.
      const gym = await Gym.findById(gymId).select('name').lean();
      pushService?.notify([askerId], { title: gym?.name ?? 'Your gym', body: 'You are in! Open the app to see your gym.', data: { kind: 'joined', route: '/home' } });
      return result;
    },
    async reject(auth, authorization, requestId, reason) {
      const gymId = await admin(auth, authorization);
      const updated = await JoinRequest.findOneAndUpdate({ _id: requestId, gymId, status: 'pending' },
        { $set: { status: 'rejected', decidedAt: now(), decidedByUserId: auth.user._id, ...(reason ? { reason } : {}) } },
        { returnDocument: 'after' }).lean();
      if (!updated) fail('JOIN_REQUEST_NOT_FOUND');
      const gym = await Gym.findById(gymId).select('name').lean();
      pushService?.notify([updated.userId], { title: gym?.name ?? 'Your gym',
        body: reason ? `Your request to join was not accepted: ${reason}` : 'Your request to join was not accepted.',
        data: { kind: 'join-declined', route: '/home' } });
      return dto(updated);
    },
  };
}

module.exports = { createJoinService };
