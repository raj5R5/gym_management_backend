const CHECK_IN_GAP_MS = 6 * 60 * 60 * 1000;
const nextAfter = (at) => new Date(at.getTime() + CHECK_IN_GAP_MS).toISOString();

async function requireOpenDay(Holiday, gymId, day) {
  const closure = await Holiday.findOne({ gymId, status: 'active', startDate: { $lte: day }, endDate: { $gte: day } })
    .select('title endDate').lean();
  if (closure) throw Object.assign(new Error('Gym is closed.'), { code: 'GYM_CLOSED_TODAY',
    details: { title: closure.title, endDate: closure.endDate.toISOString().slice(0, 10) } });
}

// Return the previous timestamp so a failed insert can release only its own claim.
function claimSlot(Profile, filter, now) {
  return Profile.findOneAndUpdate({ ...filter, $or: [{ lastCheckInAt: null },
    { lastCheckInAt: { $lte: new Date(now.getTime() - CHECK_IN_GAP_MS) } }] },
  { $set: { lastCheckInAt: now } }, { returnDocument: 'before', projection: { lastCheckInAt: 1 } }).lean();
}

function releaseSlot(Profile, profileId, now, previous) {
  return Profile.updateOne({ _id: profileId, lastCheckInAt: now },
    previous ? { $set: { lastCheckInAt: previous } } : { $unset: { lastCheckInAt: '' } });
}

module.exports = { CHECK_IN_GAP_MS, nextAfter, requireOpenDay, claimSlot, releaseSlot };
