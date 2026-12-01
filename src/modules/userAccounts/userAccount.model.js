const { Schema } = require('mongoose');
const { accountStatuses, normalizeEmail } = require('./userAccount.validation');

const userAccountSchema = new Schema({
  // Optional: an account needs an email or a verified phone (see pre-validate).
  email: { type: String, trim: true, maxlength: 254 },
  passwordHash: { type: String, select: false },
  credentialVersion: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  normalizedEmail: { type: String, select: false },
  displayName: { type: String, trim: true, minlength: 1, maxlength: 120 },
  status: { type: String, enum: accountStatuses, required: true, default: 'inactive' },
  // Set once the owner enters the code emailed to this address.
  emailVerifiedAt: { type: Date },
  // Verified Indian mobile used for sign-in and recovery: +91 and its 10 digits.
  phone: { type: String, match: /^\+91[6-9][0-9]{9}$/ },
  phoneKey: { type: String, match: /^[6-9][0-9]{9}$/ },
  phoneVerifiedAt: { type: Date },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
userAccountSchema.pre('validate', function () {
  if (this.email) this.normalizedEmail = normalizeEmail(this.email);
  if (!this.email && !this.phoneKey) this.invalidate('email', 'An account needs an email or a phone number');
});
// Partial: accounts that sign in by phone may have no email.
userAccountSchema.index({ normalizedEmail: 1 }, { unique: true, name: 'account_email_unique',
  partialFilterExpression: { normalizedEmail: { $type: 'string' } } });
userAccountSchema.index({ phoneKey: 1 }, { unique: true, name: 'account_phone_unique',
  partialFilterExpression: { phoneKey: { $type: 'string' } } });
userAccountSchema.index({ createdAt: -1, _id: -1 }, { name: 'account_list' });

function getUserAccountModel(connection) {
  return connection.models.UserAccount || connection.model('UserAccount', userAccountSchema);
}

module.exports = { getUserAccountModel };
