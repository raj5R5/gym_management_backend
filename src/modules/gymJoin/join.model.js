const { Schema } = require('mongoose');

const roles = ['member', 'trainer'];
const statuses = ['pending', 'approved', 'rejected', 'cancelled'];

// Someone signed in with a verified phone asking a gym to let them in.
const schema = new Schema({
  gymId: { type: Schema.Types.ObjectId, ref: 'Gym', required: true, immutable: true },
  userId: { type: Schema.Types.ObjectId, ref: 'UserAccount', required: true, immutable: true },
  role: { type: String, enum: roles, required: true, immutable: true },
  name: { type: String, required: true, trim: true, minlength: 1, maxlength: 120 },
  phone: { type: String, required: true, match: /^\+91[6-9][0-9]{9}$/ },
  status: { type: String, enum: statuses, required: true, default: 'pending' },
  decidedByUserId: { type: Schema.Types.ObjectId },
  decidedAt: { type: Date },
  reason: { type: String, trim: true, maxlength: 200 },
  // What approval created or linked.
  memberId: { type: Schema.Types.ObjectId },
  trainerId: { type: Schema.Types.ObjectId },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
// One open request per person per gym.
schema.index({ gymId: 1, userId: 1 }, { unique: true, name: 'join_pending_unique',
  partialFilterExpression: { status: 'pending' } });
schema.index({ gymId: 1, status: 1, createdAt: -1 }, { name: 'join_gym_status' });
schema.index({ userId: 1, createdAt: -1 }, { name: 'join_user' });

const getJoinRequestModel = (connection) => connection.models.JoinRequest || connection.model('JoinRequest', schema);
module.exports = { getJoinRequestModel, roles, statuses };
