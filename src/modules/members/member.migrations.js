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

module.exports = { dropUniqueMemberCodeIndex, backfillMemberPhoneKeys };
