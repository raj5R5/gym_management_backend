const { Schema } = require('mongoose');
const { accountStatuses, normalizeEmail } = require('./userAccount.validation');

const userAccountSchema = new Schema({
  email: { type: String, required: true, trim: true, maxlength: 254 },
  passwordHash: { type: String, select: false },
  credentialVersion: { type: Number, default: 0, min: 0, validate: Number.isSafeInteger },
  normalizedEmail: { type: String, required: true, select: false },
  displayName: { type: String, trim: true, minlength: 1, maxlength: 120 },
  status: { type: String, enum: accountStatuses, required: true, default: 'inactive' },
  // Set once the owner enters the code emailed to this address.
  emailVerifiedAt: { type: Date },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
userAccountSchema.pre('validate', function () {
  if (this.email) this.normalizedEmail = normalizeEmail(this.email);
});
userAccountSchema.index({ normalizedEmail: 1 }, { unique: true, name: 'account_email_unique' });
userAccountSchema.index({ createdAt: -1, _id: -1 }, { name: 'account_list' });

function getUserAccountModel(connection) {
  return connection.models.UserAccount || connection.model('UserAccount', userAccountSchema);
}

module.exports = { getUserAccountModel };
