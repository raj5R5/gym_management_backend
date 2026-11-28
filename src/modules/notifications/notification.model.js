const { Schema } = require('mongoose');

// What an owner had already seen when they last opened notifications in a gym.
// Notifications themselves are derived from live data; only "seen" is stored.
const schema = new Schema({
  gymId: { type: Schema.Types.ObjectId, ref: 'Gym', required: true, immutable: true },
  userId: { type: Schema.Types.ObjectId, ref: 'UserAccount', required: true, immutable: true },
  seenKeys: { type: [String], default: [], validate: (keys) => keys.length <= 5000 },
  seenAt: { type: Date, required: true },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
schema.index({ gymId: 1, userId: 1 }, { unique: true, name: 'notification_seen_user' });

const getNotificationSeenModel = (connection) =>
  connection.models.NotificationSeen || connection.model('NotificationSeen', schema);
module.exports = { getNotificationSeenModel };
