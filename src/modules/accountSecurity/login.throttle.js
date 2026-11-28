const { createHash } = require('node:crypto');
const { normalizeEmail } = require('../userAccounts/userAccount.validation');

const MAX_FAILURES = 5;
const LOCK_MS = 15 * 60 * 1000;
const digest = (email) => createHash('sha256').update(normalizeEmail(email)).digest('hex');

/** Locks an email for 15 minutes after 5 wrong passwords in a row. */
function createLoginThrottle(LoginThrottle, now = () => new Date()) {
  return {
    async check(email) {
      const record = await LoginThrottle.findById(digest(email)).lean();
      if (record?.lockedUntil && record.lockedUntil > now()) {
        const error = new Error('Too many failed sign-ins.'); error.code = 'ACCOUNT_TEMPORARILY_LOCKED';
        error.retryAfterMinutes = Math.ceil((record.lockedUntil - now()) / 60000); throw error;
      }
    },
    async failed(email) {
      const at = now();
      const record = await LoginThrottle.findOneAndUpdate({ _id: digest(email) },
        { $inc: { failures: 1 }, $set: { expireAt: new Date(at.getTime() + 24 * 60 * 60 * 1000) } },
        { upsert: true, returnDocument: 'after' }).lean();
      if (record.failures >= MAX_FAILURES) {
        await LoginThrottle.updateOne({ _id: record._id },
          { $set: { failures: 0, lockedUntil: new Date(at.getTime() + LOCK_MS) } });
      }
    },
    async succeeded(email) { await LoginThrottle.deleteOne({ _id: digest(email) }); },
  };
}
module.exports = { createLoginThrottle, MAX_FAILURES, LOCK_MS };
