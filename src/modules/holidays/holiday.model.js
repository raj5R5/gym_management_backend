const { Schema } = require('mongoose');

const options = { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false };
const gymId = { type: Schema.Types.ObjectId, ref: 'Gym', required: true, immutable: true };
const holiday = new Schema({
  gymId,
  title: { type: String, required: true, maxlength: 80 },
  startDate: { type: Date, required: true },
  endDate: { type: Date, required: true },
  days: { type: Number, required: true, min: 1, max: 31 },
  extendPlans: { type: Boolean, required: true, default: false },
  extendedCount: { type: Number, default: 0, min: 0 },
  status: { type: String, enum: ['active', 'cancelled'], default: 'active' },
}, options);
holiday.index({ gymId: 1, status: 1, startDate: 1, endDate: 1 });

const extension = new Schema({
  gymId,
  holidayId: { type: Schema.Types.ObjectId, ref: 'Holiday', required: true },
  subscriptionId: { type: Schema.Types.ObjectId, ref: 'MemberSubscription', required: true },
  days: { type: Number, required: true, min: 1, max: 31 },
}, options);
extension.index({ holidayId: 1, subscriptionId: 1 }, { unique: true });
extension.index({ gymId: 1 });

const getHolidayModel = (connection) => connection.models.Holiday || connection.model('Holiday', holiday);
const getHolidayExtensionModel = (connection) => connection.models.HolidayExtension || connection.model('HolidayExtension', extension);
module.exports = { getHolidayModel, getHolidayExtensionModel };
