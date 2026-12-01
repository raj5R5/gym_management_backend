const { memberPhoneKey } = require('./member.phone');

/** Member codes stopped being unique: drop the old unique index before indexes are created. */
async function dropUniqueMemberCodeIndex(MemberProfile) {
  try {
    await MemberProfile.collection.dropIndex('member_gym_code_unique');
  } catch (error) {
    // Already gone, or the collection does not exist yet.
    if (!['IndexNotFound', 'NamespaceNotFound'].includes(error.codeName)) throw error;
  }
}

/** Gives older members a phone key; a number already taken is left without one. */
async function backfillMemberPhoneKeys(MemberProfile, logger) {
  let updated = 0, skipped = 0;
  const rows = await MemberProfile.find({ phoneKey: { $exists: false } }).select('_id gymId phone').sort({ createdAt: 1, _id: 1 }).lean();
  for (const row of rows) {
    const phoneKey = memberPhoneKey(row.phone);
    try {
      const result = await MemberProfile.updateOne({ _id: row._id, phoneKey: { $exists: false } }, { $set: { phoneKey } });
      updated += result.modifiedCount;
    } catch (error) {
      if (error.code !== 11000) throw error;
      skipped += 1;
    }
  }
  if (updated || skipped) logger?.info({ updated, skipped }, 'Member phone keys backfilled');
  return { updated, skipped };
}

/** Gives older trainers a phone key, so they can be found when they sign in by phone. */
async function backfillTrainerPhoneKeys(TrainerProfile) {
  if (!TrainerProfile) return 0;
  const rows = await TrainerProfile.find({ phoneKey: { $exists: false } }).select('_id phone').lean();
  for (const row of rows) {
    await TrainerProfile.updateOne({ _id: row._id, phoneKey: { $exists: false } }, { $set: { phoneKey: memberPhoneKey(row.phone) } });
  }
  return rows.length;
}

/** Visits stopped being one per day (6-hour rule): drop the old unique per-day index. */
async function dropUniqueVisitDayIndex(MemberVisit) {
  if (!MemberVisit) return;
  try {
    await MemberVisit.collection.dropIndex('visit_member_day_unique');
  } catch (error) {
    if (!['IndexNotFound', 'NamespaceNotFound'].includes(error.codeName)) throw error;
  }
}

/**
 * Members linked by phone before linking copied the verification: their
 * account proved the same number by SMS, so mark the member's phone verified.
 */
async function backfillLinkedPhoneVerification(MemberProfile, UserAccount, logger) {
  const rows = await MemberProfile.find({ userId: { $exists: true }, phoneKey: { $exists: true },
    phoneVerifiedAt: { $exists: false } }).select('_id userId phoneKey').limit(5000).lean();
  let fixed = 0;
  for (const row of rows) {
    const user = await UserAccount.findOne({ _id: row.userId, phoneKey: row.phoneKey, phoneVerifiedAt: { $type: 'date' } })
      .select('phoneVerifiedAt').lean();
    if (!user) continue;
    const result = await MemberProfile.updateOne({ _id: row._id, phoneKey: row.phoneKey, phoneVerifiedAt: { $exists: false } },
      { $set: { phoneVerifiedAt: user.phoneVerifiedAt } });
    fixed += result.modifiedCount;
  }
  if (fixed) logger?.info({ fixed }, 'Linked member phones marked verified');
  return fixed;
}

module.exports = { dropUniqueMemberCodeIndex, backfillMemberPhoneKeys, backfillTrainerPhoneKeys, dropUniqueVisitDayIndex,
  backfillLinkedPhoneVerification };
