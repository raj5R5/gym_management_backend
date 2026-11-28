const { createHash, randomInt } = require('node:crypto');
const { normalizeEmail } = require('../userAccounts/userAccount.validation');
const { hashPassword, verifyPassword } = require('../auth/password');

const digest = (value) => createHash('sha256').update(value).digest('hex');
const CODE_MINUTES = 15;
const MAX_CODE_ATTEMPTS = 5;
function fail(code) { const error = new Error('Account security request failed.'); error.code = code; throw error; }

/**
 * Signed-in account protection: change password, see and end other sessions,
 * and verify the sign-in email with a short code.
 */
function createAccountSecurityService({ UserAccount, AuthSession, RefreshTokenRecord, EmailVerification, delivery,
  logger, now = () => new Date(), hash = hashPassword }) {
  /** Ends every other session: bumps the credential version, keeps this one on it. */
  async function endOtherSessions(userId, currentSessionId, set = {}) {
    const user = await UserAccount.findOneAndUpdate({ _id: userId, status: 'active' },
      { $inc: { credentialVersion: 1 }, $set: set }, { returnDocument: 'after' }).lean();
    if (!user) fail('INVALID_AUTHENTICATION');
    await AuthSession.updateOne({ _id: currentSessionId }, { $set: { credentialVersion: user.credentialVersion } });
    const others = await AuthSession.find({ userId, status: 'active', _id: { $ne: currentSessionId } }).select('_id').lean();
    const ids = others.map((session) => session._id);
    if (ids.length) {
      await AuthSession.updateMany({ _id: { $in: ids } }, { $set: { status: 'revoked', revokedAt: now() } });
      await RefreshTokenRecord.updateMany({ sessionId: { $in: ids }, revokedAt: null }, { $set: { revokedAt: now() } });
    }
    return { user, ended: ids.length };
  }

  return {
    async changePassword({ user, session }, { currentPassword, newPassword }) {
      const account = await UserAccount.findById(user._id).select('+passwordHash').lean();
      if (account && !account.passwordHash) fail('PASSWORD_NOT_SET');
      if (!await verifyPassword(account?.passwordHash, currentPassword)) fail('CURRENT_PASSWORD_INCORRECT');
      if (await verifyPassword(account.passwordHash, newPassword)) fail('PASSWORD_UNCHANGED');
      const { ended } = await endOtherSessions(user._id, session._id, { passwordHash: await hash(newPassword) });
      if (account.email) delivery?.sendChanged({ email: account.email }).catch(() => logger?.warn('Password-changed email not sent'));
      return { changed: true, otherSessionsEnded: ended };
    },
    async sessions({ user, session }) {
      const rows = await AuthSession.find({ userId: user._id, status: 'active', expiresAt: { $gt: now() },
        idleExpiresAt: { $gt: now() } }).sort({ lastUsedAt: -1 }).limit(50).lean();
      return rows.map((row) => ({ id: String(row._id), clientType: row.clientType, current: String(row._id) === String(session._id),
        signedInAt: row.createdAt, lastUsedAt: row.lastUsedAt }));
    },
    async signOutOthers({ user, session }) {
      const { ended } = await endOtherSessions(user._id, session._id);
      return { otherSessionsEnded: ended };
    },
    async sendVerification({ user }) {
      const account = await UserAccount.findById(user._id).lean();
      if (!account || account.status !== 'active') fail('INVALID_AUTHENTICATION');
      if (!account.email) fail('EMAIL_NOT_SET');
      if (account.emailVerifiedAt) fail('EMAIL_ALREADY_VERIFIED');
      if (!delivery?.configured) fail('EMAIL_DELIVERY_UNAVAILABLE');
      const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      await EmailVerification.updateOne({ _id: account._id }, { $set: { codeDigest: digest(`${account._id}:${code}`),
        emailDigest: digest(normalizeEmail(account.email)), attempts: 0,
        expiresAt: new Date(now().getTime() + CODE_MINUTES * 60000) } }, { upsert: true });
      try {
        await delivery.sendVerification({ email: account.email, code, minutes: CODE_MINUTES });
      } catch {
        await EmailVerification.deleteOne({ _id: account._id });
        logger?.warn('Verification email not sent');
        fail('EMAIL_DELIVERY_UNAVAILABLE');
      }
      return { sent: true, minutes: CODE_MINUTES };
    },
    async confirmVerification({ user }, { code }) {
      const account = await UserAccount.findById(user._id).lean();
      if (!account || account.status !== 'active') fail('INVALID_AUTHENTICATION');
      if (!account.email) fail('EMAIL_NOT_SET');
      if (account.emailVerifiedAt) return { emailVerified: true };
      const pending = await EmailVerification.findOneAndUpdate({ _id: account._id, expiresAt: { $gt: now() },
        attempts: { $lt: MAX_CODE_ATTEMPTS } }, { $inc: { attempts: 1 } }, { returnDocument: 'after' }).lean();
      // The code is bound to the address it was sent to: an email change voids it.
      if (!pending || pending.emailDigest !== digest(normalizeEmail(account.email))
        || pending.codeDigest !== digest(`${account._id}:${code}`)) fail('INVALID_VERIFICATION_CODE');
      await UserAccount.updateOne({ _id: account._id }, { $set: { emailVerifiedAt: now() } });
      await EmailVerification.deleteOne({ _id: account._id });
      return { emailVerified: true };
    },
  };
}
module.exports = { createAccountSecurityService, CODE_MINUTES, MAX_CODE_ATTEMPTS };
