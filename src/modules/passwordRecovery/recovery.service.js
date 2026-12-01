const { randomBytes, createHash } = require('node:crypto');
const { normalizeEmail } = require('../userAccounts/userAccount.validation');
const { hashPassword } = require('../auth/password');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const transactionOptions = { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, maxCommitTimeMS: 15000 };
const activePhoneAccount = (phoneKey) => ({ phoneKey, phoneVerifiedAt: { $type: 'date' }, status: 'active' });
function fail(code) { const error = new Error('Account recovery unavailable.'); error.code = code; throw error; }
function createRecoveryService({ UserAccount, AuthSession, RefreshTokenRecord, PasswordRecovery,
  delivery, otpService, logger, ttl = 900, now = () => new Date(), hash = hashPassword }) {
  const queue = []; const running = new Set(); let stopped = false;
  async function sendPhoneReset(phoneKey) {
    const user = await UserAccount.findOne(activePhoneAccount(phoneKey)).select('_id credentialVersion').lean();
    if (user) await otpService.request({ phoneKey, purpose: 'reset', userId: user._id,
      credentialVersion: user.credentialVersion ?? 0 });
  }
  async function processJob(job) {
    let tokenId;
    try {
      if (job.kind === 'changed') { await delivery.sendChanged({ email: job.email }); return; }
      if (job.kind === 'phone') { await sendPhoneReset(job.phone); return; }
      const user = await UserAccount.findOne({ normalizedEmail: job.email, status: 'active' }).select('+passwordHash').lean();
      if (!user?.passwordHash) return;
      const token = randomBytes(32).toString('base64url'); tokenId = digest(token);
      await PasswordRecovery.create({ _id: tokenId, userId: user._id,
        emailDigest: digest(normalizeEmail(user.email)), credentialVersion: user.credentialVersion ?? 0,
        expiresAt: new Date(now().getTime() + ttl * 1000) });
      await delivery.sendRecovery({ email: user.email, token, minutes: Math.ceil(ttl / 60) });
    } catch (error) {
      if (job.kind === 'phone' && ['OTP_RESEND_TOO_SOON', 'OTP_LIMIT_REACHED'].includes(error.code)) return;
      // Never log provider errors, recipients or the raw proof. No successful-
      // delivery claim is made by the generic HTTP acceptance response.
      logger?.warn('Account recovery delivery failed; retry through recovery or support');
      if (tokenId) {
        try { await PasswordRecovery.deleteOne({ _id: tokenId, usedAt: null }); }
        catch { logger?.warn('Recovery proof cleanup deferred until expiry'); }
      }
    }
  }
  function pump() {
    while (queue.length && running.size < 4) {
      const task = processJob(queue.shift()); running.add(task);
      task.finally(() => { running.delete(task); pump(); });
    }
  }
  function canEnqueue() { return !stopped && queue.length + running.size < 100; }
  function schedule(job) { queue.push(job); queueMicrotask(pump); }
  function enqueue(job) {
    if (!canEnqueue() || !delivery.configured) fail('PASSWORD_RECOVERY_UNAVAILABLE');
    schedule(job);
  }
  async function revokeSessions(userId, session) {
    await AuthSession.updateMany({ userId }, { $set: { status: 'revoked', revokedAt: now() } }, { session });
    const sessions = await AuthSession.find({ userId }).session(session).select('_id').lean();
    await RefreshTokenRecord.updateMany({ sessionId: { $in: sessions.map((row) => row._id) } },
      { $set: { revokedAt: now() } }, { session });
  }
  return {
    request(email) { enqueue({ kind: 'recovery', email: normalizeEmail(email) }); },
    requestPhone(phone) {
      // Identical acceptance for every number, independent of lookup and SMS delivery.
      if (canEnqueue()) schedule({ kind: 'phone', phone });
    },
    async drain() { while (queue.length || running.size) { pump(); await Promise.all([...running]); } },
    async stop() { stopped = true; queue.length = 0; await Promise.all([...running]); },
    async completePhone({ phone, code, password }) {
      try {
        const user = await UserAccount.findOne(activePhoneAccount(phone)).lean();
        if (!user) fail('INVALID_OTP');
        const consume = await otpService.checkCode({ phoneKey: phone, purpose: 'reset', code,
          userId: user._id, credentialVersion: user.credentialVersion ?? 0, sentSince: user.phoneVerifiedAt });
        const passwordHash = await hash(password);
        const session = await UserAccount.db.startSession();
        try {
          return await session.withTransaction(async () => {
            await consume(session);
            // Match the account and phone that received the code. The revision
            // also invalidates sessions started from credentials read before the reset.
            const updated = await UserAccount.findOneAndUpdate({
              _id: user._id, phoneKey: phone, status: 'active', phoneVerifiedAt: user.phoneVerifiedAt,
              credentialVersion: user.credentialVersion ?? { $exists: false },
            }, { $set: { passwordHash }, $inc: { credentialVersion: 1 } },
            { session, runValidators: true, returnDocument: 'after' }).lean();
            if (!updated) fail('INVALID_OTP');
            await revokeSessions(user._id, session);
            return updated;
          }, transactionOptions);
        } finally { await session.endSession(); }
      } catch (error) {
        if (error.code === 'INVALID_OTP') throw error;
        fail('PASSWORD_RECOVERY_STORAGE_UNAVAILABLE');
      }
    },
    async complete(token, newPassword) {
      try {
      if (!delivery.configured) fail('PASSWORD_RECOVERY_UNAVAILABLE');
      const tokenId = digest(token);
      const proof = await PasswordRecovery.findOne({ _id: tokenId, usedAt: null, expiresAt: { $gt: now() } }).lean();
      if (!proof) fail('INVALID_RECOVERY_CREDENTIAL');
      const passwordHash = await hash(newPassword);
      const session = await UserAccount.db.startSession(); let email;
      try {
        await session.withTransaction(async () => {
          const activeProof = await PasswordRecovery.findOneAndUpdate({ _id: tokenId, usedAt: null,
            expiresAt: { $gt: now() } }, { $set: { usedAt: now() } }, { session, returnDocument: 'after' }).lean();
          if (!activeProof) fail('INVALID_RECOVERY_CREDENTIAL');
          const user = await UserAccount.findById(activeProof.userId).session(session).select('+passwordHash').lean();
          if (!user || user.status !== 'active' || !user.passwordHash
            || (user.credentialVersion ?? 0) !== activeProof.credentialVersion
            || digest(normalizeEmail(user.email)) !== activeProof.emailDigest) fail('INVALID_RECOVERY_CREDENTIAL');
          // Updating the user serializes concurrent resets. Session credential
          // revisions also reject a stale login/refresh racing this transaction.
          const updated = await UserAccount.updateOne({ _id: user._id, passwordHash: user.passwordHash,
            status: 'active', normalizedEmail: normalizeEmail(user.email) },
          { $set: { passwordHash }, $inc: { credentialVersion: 1 } }, { session, runValidators: true });
          if (updated.matchedCount !== 1) fail('INVALID_RECOVERY_CREDENTIAL');
          await revokeSessions(user._id, session);
          email = user.email;
        }, transactionOptions);
      } catch (error) {
        if (error.code === 'INVALID_RECOVERY_CREDENTIAL') throw error;
        fail('PASSWORD_RECOVERY_STORAGE_UNAVAILABLE');
      } finally { await session.endSession(); }
      try { enqueue({ kind: 'changed', email }); }
      catch { logger?.warn('Password change notification unavailable; reset remains committed'); }
      return { passwordChanged: true };
      } catch (error) {
        if (['INVALID_RECOVERY_CREDENTIAL', 'PASSWORD_RECOVERY_UNAVAILABLE', 'PASSWORD_RECOVERY_STORAGE_UNAVAILABLE'].includes(error.code)) throw error;
        fail('PASSWORD_RECOVERY_STORAGE_UNAVAILABLE');
      }
    },
  };
}
module.exports = { createRecoveryService };
