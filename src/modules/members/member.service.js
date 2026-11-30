const { personName } = require('./member.name');
const { gymCalendar } = require('../gymDashboard/dashboard.period');
const { requireAdultMember } = require('./member.age');
const { photoFields } = require('../memberPhotos/photo.dto');
const { objectId } = require('../gyms/gym.validation');
const { createMember, onboardMember, updateMember, memberListQuery } = require('./member.validation');
const { memberPhoneKey } = require('./member.phone');
function fail(code, details) {
  const error = new Error('Member operation failed.'); error.code = code;
  if (details) error.details = details;
  throw error;
}
function parse(schema, value) {
  const result = schema.safeParse(value);
  if (!result.success) fail('VALIDATION_ERROR');
  return result.data;
}
function memberDto(member) {
  return { ...photoFields(member), id: String(member._id), gymId: String(member.gymId), userId: member.userId ? String(member.userId) : undefined,
    memberCode: member.memberCode,
    firstName: member.firstName, lastName: member.lastName, phone: member.phone,
    phoneVerified: Boolean(member.phoneVerifiedAt),
    dateOfBirth: member.dateOfBirth ? member.dateOfBirth.toISOString().slice(0, 10) : undefined,
    gender: member.gender, address: member.address, emergencyContact: member.emergencyContact,
    status: member.status, createdAt: member.createdAt, updatedAt: member.updatedAt };
}
/** The next M0001-style code. Codes may repeat by design, so a running number is enough. */
async function nextMemberCode(MemberProfile, gymId, session) {
  const count = await MemberProfile.countDocuments({ gymId }).session(session ?? null);
  return `M${String(count + 1).padStart(4, '0')}`;
}
function createMemberService({ MemberProfile, UserAccount, Gym = MemberProfile.db.models.Gym, authorizationService,
  PhoneCheck = MemberProfile.db.models.PhoneCheck }) {
  async function scope(auth, authorization, allowed) {
    // Re-resolve server-side access for service callers, never trust a body tenant/role.
    authorizationService.requireRoles(auth, authorization, allowed, authorization?.gymId);
    const current = await authorizationService.requireGymAccess(auth, authorization.gymId);
    authorizationService.requireRoles(auth, current, allowed, authorization.gymId);
    return current.gymId;
  }
  async function existing(gymId, memberId) {
    const id = parse(objectId, memberId);
    const member = await MemberProfile.findOne({ _id: id, gymId }).lean();
    if (!member) fail('MEMBER_NOT_FOUND');
    return member;
  }
  // One member per phone number in a gym; the unique index also guards races.
  async function requireFreePhone(gymId, phoneKey, session, exceptId) {
    const taken = await MemberProfile.findOne({ gymId, phoneKey, ...(exceptId ? { _id: { $ne: exceptId } } : {}) })
      .select('_id firstName lastName memberCode').session(session ?? null).lean();
    if (taken) fail('DUPLICATE_MEMBER_PHONE', { memberId: String(taken._id),
      name: personName(taken), memberCode: taken.memberCode });
  }
  const nextCode = (gymId, session) => nextMemberCode(MemberProfile, gymId, session);
  async function insert(gymId, data, userId, session) {
    if (data.dateOfBirth) requireAdultMember(data.dateOfBirth, (await gymCalendar(Gym, gymId, new Date(), session)).label);
    const phoneKey = memberPhoneKey(data.phone);
    await requireFreePhone(gymId, phoneKey, session);
    const memberCode = data.memberCode ?? await nextCode(gymId, session);
    // Verified by SMS code while the owner was adding them: used up here.
    const checked = PhoneCheck ? await PhoneCheck.findOneAndDelete({ gymId, phoneKey, expiresAt: { $gt: new Date() } },
      { session: session ?? null }).lean() : null;
    const record = { ...data, memberCode, phoneKey, gymId, ...(userId ? { userId } : {}),
      ...(checked ? { phoneVerifiedAt: checked.verifiedAt } : {}) };
    for (const key of Object.keys(record)) if (record[key] === null) delete record[key];
    const created = session ? (await MemberProfile.create([record], { session }))[0] : await MemberProfile.create(record);
    return memberDto(created.toObject());
  }
  return {
    async onboardForComplete(auth, authorization, input, session) {
      if (!session?.inTransaction() || session.client !== MemberProfile.db.getClient()) fail('INVALID_TRANSACTION_CONTEXT');
      const gymId = await scope(auth, authorization, ['admin']);
      const data = parse(onboardMember, input);

      return insert(gymId, { ...data, status: 'active' }, undefined, session);
    },
    async onboard(auth, authorization, input) {
      const gymId = await scope(auth, authorization, ['admin', 'trainer']);
      const data = parse(onboardMember, input);

      return insert(gymId, { ...data, status: 'active' });
    },
    async create(auth, authorization, input, { linkedUserId } = {}) {
      const gymId = await scope(auth, authorization, ['admin']);
      const data = parse(createMember, input);

      // Reserved for trusted server callers; HTTP bodies cannot set this relationship.
      const userId = linkedUserId === undefined ? undefined : parse(objectId, linkedUserId);
      if (userId && !await UserAccount.exists({ _id: userId })) fail('USER_ACCOUNT_NOT_FOUND');
      return insert(gymId, data, userId);
    },
    async get(auth, authorization, memberId) {
      const gymId = await scope(auth, authorization, ['admin', 'trainer']);
      return memberDto(await existing(gymId, memberId));
    },
    async list(auth, authorization, query) {
      const gymId = await scope(auth, authorization, ['admin', 'trainer']);
      const { page, limit, status, search } = parse(memberListQuery, query);
      const filter = { gymId, ...(status ? { status } : {}) };
      if (search) {
        const literal = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = ['memberCode', 'firstName', 'lastName', 'phone'].map((field) =>
          ({ [field]: { $regex: literal, $options: 'i' } }));
      }
      const [records, total] = await Promise.all([
        MemberProfile.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * limit).limit(limit).lean(),
        MemberProfile.countDocuments(filter),
      ]);
      return { data: records.map(memberDto), pagination: { page, limit, total } };
    },
    async update(auth, authorization, memberId, input) {
      const gymId = await scope(auth, authorization, ['admin']);
      const data = parse(updateMember, input);
      const previous = await existing(gymId, memberId);
      // Check the stored DOB first: replacing or clearing it cannot bypass the minor restriction.
      if (previous.dateOfBirth || data.dateOfBirth) {
        const today = (await gymCalendar(Gym, gymId)).label;
        requireAdultMember(previous.dateOfBirth, today);
        requireAdultMember(data.dateOfBirth, today);
      }

      const set = {}, unset = {};
      for (const [key, value] of Object.entries(data)) {
        if (value === null) unset[key] = ''; else set[key] = value;
      }
      if (data.phone) {
        set.phoneKey = memberPhoneKey(data.phone);
        await requireFreePhone(gymId, set.phoneKey, undefined, previous._id);
        // A different number has not been verified.
        if (set.phoneKey !== previous.phoneKey) unset.phoneVerifiedAt = '';
      }
      const member = await MemberProfile.findOneAndUpdate({ _id: memberId, gymId },
        { ...(Object.keys(set).length ? { $set: set } : {}), ...(Object.keys(unset).length ? { $unset: unset } : {}) },
        { returnDocument: 'after', runValidators: true }).lean();
      if (!member) fail('MEMBER_NOT_FOUND');
      return memberDto(member);
    },
  };
}
module.exports = { createMemberService, nextMemberCode };
