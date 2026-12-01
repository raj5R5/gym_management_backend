const { registerOwner } = require('./registration.validation');
const { hashPassword } = require('../auth/password');
const { nameKey } = require('../gyms/gym.service');

function fail(code) { const error = new Error('Owner registration failed.'); error.code = code; throw error; }
function createOwnerRegistrationService({ UserAccount, Gym, GymAccess, hash = hashPassword, otpService }) {
  return {
    /** A member or trainer account for a verified phone; gym access comes from linking or joining. */
    async registerAccountByPhone(data) {
      if (!otpService) fail('OTP_DELIVERY_UNAVAILABLE');
      const passwordHash = await hash(data.password);
      const session = await UserAccount.db.startSession();
      let created;
      try {
        await session.withTransaction(async () => {
          const phoneKey = await otpService.consumeSignupTicket(data.signupToken, session);
          if (await UserAccount.exists({ phoneKey }).session(session)) fail('PHONE_ALREADY_REGISTERED');
          const [user] = await UserAccount.create([{ displayName: data.displayName, passwordHash, status: 'active',
            phone: `+91${phoneKey}`, phoneKey, phoneVerifiedAt: new Date() }], { session });
          created = user.toObject();
        }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
        return created;
      } catch (error) {
        if (error.code === 11000 && error.keyPattern?.phoneKey) fail('PHONE_ALREADY_REGISTERED');
        throw error;
      } finally { await session.endSession(); }
    },
    /** A gym owner with a verified phone, a password and an optional email. */
    async registerByPhone(data) {
      if (!otpService) fail('OTP_DELIVERY_UNAVAILABLE');
      const passwordHash = await hash(data.password);
      const session = await UserAccount.db.startSession();
      let created;
      try {
        await session.withTransaction(async () => {
          const phoneKey = await otpService.consumeSignupTicket(data.signupToken, session);
          if (await UserAccount.exists({ phoneKey }).session(session)) fail('PHONE_ALREADY_REGISTERED');
          const [user] = await UserAccount.create([{ displayName: data.ownerFullName, passwordHash, status: 'active',
            phone: `+91${phoneKey}`, phoneKey, phoneVerifiedAt: new Date(), ...(data.email ? { email: data.email } : {}) }], { session });
          const [gym] = await Gym.create([{ name: data.gymName, nameKey: nameKey(data.gymName), status: 'active',
            ...(data.gymContactPhone === undefined ? {} : { contact: { phone: data.gymContactPhone } }),
          }], { session });
          await GymAccess.create([{ userId: user._id, gymId: gym._id, role: 'admin', status: 'active' }], { session });
          created = user.toObject();
        }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
        return created;
      } catch (error) {
        if (error.code === 20 || error.originalError?.code === 20) fail('OWNER_REGISTRATION_STORAGE_UNAVAILABLE');
        if (error.code === 11000 && error.keyPattern?.nameKey) fail('DUPLICATE_GYM_NAME');
        if (error.code === 11000 && error.keyPattern?.normalizedEmail) fail('DUPLICATE_EMAIL');
        if (error.code === 11000 && error.keyPattern?.phoneKey) fail('PHONE_ALREADY_REGISTERED');
        throw error;
      } finally { await session.endSession(); }
    },
    async register(input) {
      const parsed = registerOwner.safeParse(input);
      if (!parsed.success) fail('VALIDATION_ERROR');
      const data = parsed.data;
      // Hash once, outside a transaction callback that MongoDB may retry.
      const passwordHash = await hash(data.password);
      const session = await UserAccount.db.startSession();
      try {
        await session.withTransaction(async () => {
          // Always insert a NEW identity. An anonymous email match grants no authority.
          const [user] = await UserAccount.create([{ email: data.email,
            displayName: data.ownerFullName, passwordHash, status: 'active' }], { session });
          const [gym] = await Gym.create([{ name: data.gymName, nameKey: nameKey(data.gymName), status: 'active',
            ...(data.gymContactPhone === undefined ? {} : { contact: { phone: data.gymContactPhone } }),
          }], { session });
          await GymAccess.create([{ userId: user._id, gymId: gym._id, role: 'admin', status: 'active' }], { session });
        }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
        // No sessions/tokens, security fields or private existing-account data are returned.
        return { accountCreated: true, gymCreated: true };
      } catch (error) {
        if (error.code === 20 || error.originalError?.code === 20) fail('OWNER_REGISTRATION_STORAGE_UNAVAILABLE');
        if (error.code === 11000 && error.keyPattern?.nameKey) fail('DUPLICATE_GYM_NAME');
        throw error;
      } finally { await session.endSession(); }
    },
  };
}
module.exports = { createOwnerRegistrationService };
