const { randomBytes } = require('node:crypto');
const { digest } = require('./otp.provider');
const { verifyPassword } = require('../auth/password');

const CODE_TTL_MS = 10 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const WINDOW_MS = 60 * 60 * 1000;
const SENDS_PER_WINDOW = 5;
const MAX_ATTEMPTS = 5;
const TICKET_TTL_MS = 15 * 60 * 1000;

function fail(code, details) {
  const error = new Error('Phone verification failed.'); error.code = code;
  if (details) error.details = details;
  throw error;
}
const seconds = (ms) => Math.max(1, Math.ceil(ms / 1000));

/**
 * One-time codes sent by SMS. This server owns the limits (resend wait, sends
 * per hour, wrong tries, single use); the provider only delivers and checks.
 * Codes and phone numbers are never logged.
 */
function createPhoneOtpService({ PhoneOtp, PhoneSignupTicket, provider, now = () => new Date() }) {
  function requireProvider() { if (!provider) fail('OTP_DELIVERY_UNAVAILABLE'); return provider; }

  async function request({ phoneKey, purpose, userId }) {
    const sender = requireProvider();
    const at = now();
    const existing = await PhoneOtp.findOne({ phoneKey, purpose }).lean();
    if (existing) {
      const wait = existing.lastSentAt.getTime() + RESEND_MS - at.getTime();
      if (wait > 0) fail('OTP_RESEND_TOO_SOON', { retryAfterSeconds: seconds(wait) });
    }
    const windowOpen = existing && at.getTime() - existing.windowStartedAt.getTime() < WINDOW_MS;
    if (windowOpen && existing.sendsInWindow >= SENDS_PER_WINDOW) {
      fail('OTP_LIMIT_REACHED', { retryAfterSeconds: seconds(existing.windowStartedAt.getTime() + WINDOW_MS - at.getTime()) });
    }
    const windowStartedAt = windowOpen ? existing.windowStartedAt : at;
    const expiresAt = new Date(at.getTime() + CODE_TTL_MS);
    const fields = { provider: sender.name, expiresAt, attempts: 0, lastSentAt: at, windowStartedAt,
      sendsInWindow: windowOpen ? existing.sendsInWindow + 1 : 1,
      purgeAt: new Date(Math.max(expiresAt.getTime(), windowStartedAt.getTime() + WINDOW_MS)) };
    // Reserve the send first, so two quick taps cannot both send an SMS.
    let record;
    if (existing) {
      record = await PhoneOtp.findOneAndUpdate({ _id: existing._id, lastSentAt: existing.lastSentAt },
        { $set: { ...fields, ...(userId ? { userId } : {}) }, $unset: { codeDigest: '', ...(userId ? {} : { userId: '' }) } },
        { returnDocument: 'after' }).lean();
      if (!record) fail('OTP_RESEND_TOO_SOON', { retryAfterSeconds: seconds(RESEND_MS) });
    } else {
      try {
        record = (await PhoneOtp.create({ phoneKey, purpose, ...fields, ...(userId ? { userId } : {}) })).toObject();
      } catch (error) {
        if (error.code === 11000) fail('OTP_RESEND_TOO_SOON', { retryAfterSeconds: seconds(RESEND_MS) });
        throw error;
      }
    }
    const sent = await sender.send(phoneKey);
    if (sent.codeDigest) await PhoneOtp.updateOne({ _id: record._id }, { $set: { codeDigest: sent.codeDigest } });
    return { sent: true, resendAfterSeconds: seconds(RESEND_MS), expiresInSeconds: seconds(CODE_TTL_MS) };
  }

  /** Checks and uses up a code. Any failure is the same INVALID_OTP. */
  async function verify({ phoneKey, purpose, code, userId }) {
    const sender = requireProvider();
    const at = now();
    const record = await PhoneOtp.findOneAndUpdate({ phoneKey, purpose, provider: sender.name,
      expiresAt: { $gt: at }, attempts: { $lt: MAX_ATTEMPTS }, ...(userId ? { userId } : {}) },
    { $inc: { attempts: 1 } }, { returnDocument: 'after' }).lean();
    if (!record || !await sender.verify(phoneKey, code, record)) fail('INVALID_OTP');
    const used = await PhoneOtp.updateOne({ _id: record._id, expiresAt: { $gt: at } }, { $set: { expiresAt: at } });
    if (used.modifiedCount !== 1) fail('INVALID_OTP');
  }

  async function issueSignupTicket(phoneKey) {
    const token = randomBytes(32).toString('base64url');
    await PhoneSignupTicket.create({ tokenDigest: digest(token), phoneKey,
      expiresAt: new Date(now().getTime() + TICKET_TTL_MS) });
    return { signupToken: token, expiresInSeconds: seconds(TICKET_TTL_MS) };
  }

  /** Uses up a sign-up ticket inside the caller's transaction and returns its phone. */
  async function consumeSignupTicket(token, session) {
    const at = now();
    const ticket = await PhoneSignupTicket.findOneAndUpdate({ tokenDigest: digest(token), usedAt: null, expiresAt: { $gt: at } },
      { $set: { usedAt: at } }, { session, returnDocument: 'after' }).lean();
    if (!ticket) fail('SIGNUP_TICKET_INVALID');
    return ticket.phoneKey;
  }

  /**
   * Proves it is really the account holder before a sensitive change: the
   * current password, or a code sent to the account's verified phone.
   */
  async function confirmUser(user, { currentPassword, otpCode } = {}) {
    if (currentPassword !== undefined) return verifyPassword(user.passwordHash, currentPassword);
    if (otpCode !== undefined && user.phoneKey && user.phoneVerifiedAt) {
      try { await verify({ phoneKey: user.phoneKey, purpose: 'confirm', code: otpCode, userId: user._id }); return true; }
      catch (error) { if (error.code === 'INVALID_OTP') return false; throw error; }
    }
    return false;
  }

  return { request, verify, issueSignupTicket, consumeSignupTicket, confirmUser };
}

module.exports = { createPhoneOtpService };
