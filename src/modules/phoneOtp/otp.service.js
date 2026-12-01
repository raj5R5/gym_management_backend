const { randomBytes } = require('node:crypto');
const { digest } = require('./otp.provider');
const { verifyPassword } = require('../auth/password');
const { displayPhone } = require('./phone');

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
function createPhoneOtpService({ UserAccount, PhoneOtp, PhoneSignupTicket, provider, now = () => new Date() }) {
  function requireProvider() { if (!provider) fail('OTP_DELIVERY_UNAVAILABLE'); return provider; }

  async function request({ phoneKey, purpose, userId, credentialVersion }) {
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
      purgeAt: new Date(Math.max(expiresAt.getTime(), windowStartedAt.getTime() + WINDOW_MS)),
      ...(userId ? { userId } : {}), ...(credentialVersion === undefined ? {} : { credentialVersion }) };
    // Reserve the send first, so two quick taps cannot both send an SMS.
    let record;
    if (existing) {
      record = await PhoneOtp.findOneAndUpdate({ _id: existing._id, lastSentAt: existing.lastSentAt },
        { $set: fields, $unset: { codeDigest: '', ...(userId ? {} : { userId: '' }) } },
        { returnDocument: 'after' }).lean();
      if (!record) fail('OTP_RESEND_TOO_SOON', { retryAfterSeconds: seconds(RESEND_MS) });
    } else {
      try {
        record = (await PhoneOtp.create({ phoneKey, purpose, ...fields })).toObject();
      } catch (error) {
        if (error.code === 11000) fail('OTP_RESEND_TOO_SOON', { retryAfterSeconds: seconds(RESEND_MS) });
        throw error;
      }
    }
    const sent = await sender.send(phoneKey);
    if (sent.codeDigest) await PhoneOtp.updateOne({ _id: record._id, lastSentAt: at }, { $set: { codeDigest: sent.codeDigest } });
    return { sent: true, resendAfterSeconds: seconds(RESEND_MS), expiresInSeconds: seconds(CODE_TTL_MS) };
  }

  /** Counts attempts immediately and lets the caller claim a valid code with its transaction. */
  async function checkCode({ phoneKey, purpose, code, userId, credentialVersion, sentSince }) {
    if (!provider && purpose === 'reset') fail('INVALID_OTP');
    const sender = requireProvider();
    const record = await PhoneOtp.findOneAndUpdate({ phoneKey, purpose, provider: sender.name,
      expiresAt: { $gt: now() }, attempts: { $lt: MAX_ATTEMPTS }, ...(userId ? { userId } : {}),
      ...(credentialVersion === undefined ? {} : { credentialVersion }),
      ...(sentSince ? { lastSentAt: { $gte: sentSince } } : {}) },
    { $inc: { attempts: 1 } }, { returnDocument: 'after' }).lean();
    if (!record || !await sender.verify(phoneKey, code, record)) fail('INVALID_OTP');
    return async (session) => {
      const at = now();
      const used = await PhoneOtp.updateOne({ _id: record._id, lastSentAt: record.lastSentAt, expiresAt: { $gt: at } },
        { $set: { expiresAt: at } }, { session });
      if (used.modifiedCount !== 1) fail('INVALID_OTP');
    };
  }

  async function verify(input) {
    const consume = await checkCode(input);
    await consume();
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

  async function verifySignup(phoneKey, code) {
    await verify({ phoneKey, purpose: 'signin', code });
    if (await UserAccount.exists({ phoneKey })) return { status: 'account_exists' };
    return { status: 'new_account', phone: displayPhone(phoneKey), ...await issueSignupTicket(phoneKey) };
  }

  return { request, verify, verifySignup, checkCode, consumeSignupTicket, confirmUser };
}

module.exports = { createPhoneOtpService };
