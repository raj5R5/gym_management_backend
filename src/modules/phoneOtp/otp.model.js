const { Schema } = require('mongoose');

const purposes = ['signin', 'reset', 'confirm', 'phone-change', 'member-phone', 'new-member-phone'];

// One pending code per phone and purpose. Kept until the hourly send window ends.
const otpSchema = new Schema({
  phoneKey: { type: String, required: true, match: /^[6-9][0-9]{9}$/ },
  purpose: { type: String, enum: purposes, required: true },
  // Binds account, member and gym verification codes to the relevant record.
  userId: { type: Schema.Types.ObjectId },
  // Password and session changes invalidate outstanding password reset codes.
  credentialVersion: { type: Number },
  provider: { type: String, required: true, maxlength: 40 },
  // Only for providers where this server makes the code; never the code itself.
  codeDigest: { type: String, match: /^[a-f0-9]{64}$/ },
  expiresAt: { type: Date, required: true },
  attempts: { type: Number, required: true, default: 0, min: 0 },
  lastSentAt: { type: Date, required: true },
  windowStartedAt: { type: Date, required: true },
  sendsInWindow: { type: Number, required: true, min: 0 },
  purgeAt: { type: Date, required: true },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
otpSchema.index({ phoneKey: 1, purpose: 1 }, { unique: true, name: 'phone_otp_phone_purpose_unique' });
otpSchema.index({ purgeAt: 1 }, { expireAfterSeconds: 0, name: 'phone_otp_purge' });

// Proof that a phone was verified, so a new account can be created for it.
const ticketSchema = new Schema({
  tokenDigest: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
  phoneKey: { type: String, required: true, match: /^[6-9][0-9]{9}$/ },
  expiresAt: { type: Date, required: true },
  usedAt: { type: Date },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
ticketSchema.index({ tokenDigest: 1 }, { unique: true, name: 'phone_signup_ticket_unique' });
ticketSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 3600, name: 'phone_signup_ticket_purge' });

// A phone the owner verified while adding a member, before the member is saved.
// Saving that member in the same gym within the hour marks the phone verified.
const phoneCheckSchema = new Schema({
  gymId: { type: Schema.Types.ObjectId, required: true },
  phoneKey: { type: String, required: true, match: /^[6-9][0-9]{9}$/ },
  verifiedAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
phoneCheckSchema.index({ gymId: 1, phoneKey: 1 }, { unique: true, name: 'phone_check_gym_phone_unique' });
phoneCheckSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0, name: 'phone_check_expiry' });

const getPhoneCheckModel = (connection) => connection.models.PhoneCheck || connection.model('PhoneCheck', phoneCheckSchema);
const getPhoneOtpModel = (connection) => connection.models.PhoneOtp || connection.model('PhoneOtp', otpSchema);
const getPhoneSignupTicketModel = (connection) => connection.models.PhoneSignupTicket
  || connection.model('PhoneSignupTicket', ticketSchema);

module.exports = { getPhoneOtpModel, getPhoneSignupTicketModel, getPhoneCheckModel, purposes };
