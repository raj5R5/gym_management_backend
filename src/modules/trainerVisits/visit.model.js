const { Schema } = require('mongoose');

const reference = (ref) => ({ type: Schema.Types.ObjectId, ref, required: true, immutable: true });
const schema = new Schema({
  gymId: reference('Gym'), trainerId: reference('TrainerProfile'), userId: reference('UserAccount'),
  visitDate: { type: Date, required: true, immutable: true,
    validate: (value) => value.toISOString().endsWith('T00:00:00.000Z') },
  checkedInAt: { type: Date, required: true, immutable: true },
  method: { type: String, enum: ['qr'], required: true, immutable: true },
}, { timestamps: true, strict: 'throw', bufferCommands: false, autoCreate: false, autoIndex: false });
schema.index({ gymId: 1, trainerId: 1, visitDate: 1 }, { name: 'trainer_visit_day' });
schema.pre('save', function () { if (!this.isNew) throw new Error('Visits cannot be rewritten'); });
schema.pre(['replaceOne', 'findOneAndReplace', 'findOneAndUpdate', 'updateOne', 'updateMany'], function () {
  throw new Error('Visits are append-only');
});

function getTrainerVisitModel(connection) {
  return connection.models.TrainerVisit || connection.model('TrainerVisit', schema);
}
module.exports = { getTrainerVisitModel };
