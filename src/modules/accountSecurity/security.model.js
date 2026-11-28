const { Schema } = require('mongoose');

// Failed sign-ins per email (stored as a digest, never the address). Unknown
// emails are counted too, so a lock reveals nothing about which accounts exist.
const throttle = new Schema({
  _id: { type: String, match: /^[a-f0-9]{64}$/ },
  failures: { type: Number, default: 0, min: 0 },
  lockedUntil: { type: Date, default: null },
  expireAt: { type: Date, required: true },
}, { timestamps: true, strict: 'throw', autoCreate: false, autoIndex: false, bufferCommands: false });
throttle.index({ expireAt: 1 }, { expireAfterSeconds: 0, name: 'login_throttle_expiry' });

// One pending email-verification code per account; only its digest is stored.
const verification = new Schema({
  _id: { type: Schema.Types.ObjectId, ref: 'UserAccount' },
  codeDigest: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  emailDigest: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  attempts: { type: Number, default: 0, min: 0 },
  expiresAt: { type: Date, required: true },
}, { timestamps: true, strict: 'throw', autoCreate: false, autoIndex: false, bufferCommands: false });
verification.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'email_verification_expiry' });

const getLoginThrottleModel = (c) => c.models.LoginThrottle || c.model('LoginThrottle', throttle);
const getEmailVerificationModel = (c) => c.models.EmailVerification || c.model('EmailVerification', verification);
module.exports = { getLoginThrottleModel, getEmailVerificationModel };
