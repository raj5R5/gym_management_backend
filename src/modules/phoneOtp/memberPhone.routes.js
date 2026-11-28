const { Router } = require('express');
const { z } = require('zod');
const authenticate = require('../../middleware/authenticate');
const validate = require('../../middleware/validate');
const { authLimiter } = require('../auth/auth.routes');
const { objectId } = require('../gyms/gym.validation');
const { indianMobileKey } = require('./phone');

const params = z.strictObject({ gymId: objectId, memberId: objectId });
const confirm = z.strictObject({ code: z.string().regex(/^\d{4,8}$/) });
function fail(code) { const error = new Error('Member phone check failed.'); error.code = code; throw error; }

/**
 * The owner checks a member's phone: the member gets an SMS code and reads it
 * back. Only marks the number as verified; it gives the owner no other access.
 */
function createMemberPhoneRouter({ otpService, MemberProfile, authService, authorization }) {
  const router = Router({ mergeParams: true });
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  // One validate() per route: it replaces req.validated each time.
  const guard = (body) => [authenticate(authService), validate({ params, body }), authorization.requireGymAccess,
    authorization.requireRoles('admin')];
  async function member(req) {
    const record = await MemberProfile.findOne({ _id: req.validated.params.memberId, gymId: req.authorization.gymId })
      .select('phone phoneKey phoneVerifiedAt status').lean();
    if (!record) fail('MEMBER_NOT_FOUND');
    const phoneKey = indianMobileKey(record.phone);
    if (!phoneKey) fail('MEMBER_PHONE_NOT_MOBILE');
    return { record, phoneKey };
  }
  const send = (req, res, data) => res.json({ success: true, data, meta: { requestId: req.id } });
  router.post('/', authLimiter(20), ...guard(z.strictObject({})), async (req, res) => {
    const { record, phoneKey } = await member(req);
    if (record.phoneVerifiedAt) return send(req, res, { phoneVerified: true });
    return send(req, res, await otpService.request({ phoneKey, purpose: 'member-phone', userId: record._id }));
  });
  router.post('/confirm', authLimiter(30), ...guard(confirm), async (req, res) => {
    const { record, phoneKey } = await member(req);
    await otpService.verify({ phoneKey, purpose: 'member-phone', code: req.validated.body.code, userId: record._id });
    // Only if the number is still the one the code went to.
    await MemberProfile.updateOne({ _id: record._id, phone: record.phone }, { $set: { phoneVerifiedAt: new Date() } });
    return send(req, res, { phoneVerified: true });
  });
  return router;
}

module.exports = { createMemberPhoneRouter };
