const { Schema } = require('mongoose');

// A phone that receives push notifications for a signed-in account.
const deviceSchema = new Schema({
  userId: { type: Schema.Types.ObjectId, ref: 'UserAccount', required: true },
  token: { type: String, required: true, minlength: 20, maxlength: 4096 },
  platform: { type: String, enum: ['android', 'ios'], required: true },
  lastSeenAt: { type: Date, required: true },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
// A token belongs to one account at a time: signing in as someone else moves it.
deviceSchema.index({ token: 1 }, { unique: true, name: 'push_device_token_unique' });
deviceSchema.index({ userId: 1 }, { name: 'push_device_user' });

// Each gym's daily summary is sent once per gym-local day, across restarts.
const runSchema = new Schema({
  gymId: { type: Schema.Types.ObjectId, required: true },
  day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  sentAt: { type: Date, required: true },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
runSchema.index({ gymId: 1, day: 1 }, { unique: true, name: 'daily_push_gym_day_unique' });
runSchema.index({ sentAt: 1 }, { expireAfterSeconds: 60 * 24 * 3600, name: 'daily_push_purge' });

const getPushDeviceModel = (connection) => connection.models.PushDevice || connection.model('PushDevice', deviceSchema);
const getDailyPushRunModel = (connection) => connection.models.DailyPushRun || connection.model('DailyPushRun', runSchema);
module.exports = { getPushDeviceModel, getDailyPushRunModel };
