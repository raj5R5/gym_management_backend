const { Schema } = require('mongoose');

const audiences = ['everyone', 'members', 'active_members', 'trainers'];
const schema = new Schema({
  gymId: { type: Schema.Types.ObjectId, ref: 'Gym', required: true, immutable: true },
  // System-generated closure notices can prefix an 80-character holiday title.
  title: { type: String, required: true, maxlength: 92 },
  body: { type: String, required: true, maxlength: 1000 },
  audience: { type: String, enum: audiences, required: true },
  status: { type: String, enum: ['scheduled', 'sending', 'sent', 'cancelled'], required: true },
  sendAt: { type: Date, required: true },
  sentAt: Date,
  recipientCount: { type: Number, min: 0 },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
schema.index({ gymId: 1, createdAt: -1, _id: -1 });
schema.index({ gymId: 1, status: 1, sentAt: -1, _id: -1 });
schema.index({ status: 1, sendAt: 1 });

const getAnnouncementModel = (connection) => connection.models.Announcement || connection.model('Announcement', schema);
module.exports = { getAnnouncementModel, audiences };
