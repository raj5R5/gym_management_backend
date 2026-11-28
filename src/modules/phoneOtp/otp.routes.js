const { Router } = require('express');
const { z } = require('zod');
const validate = require('../../middleware/validate');
const authenticate = require('../../middleware/authenticate');
const { authLimiter } = require('../auth/auth.routes');
const { mobile, displayPhone } = require('./phone');
const { createUserAccount } = require('../userAccounts/userAccount.validation');
const { createGym, contact } = require('../gyms/gym.validation');

const code = z.string().regex(/^\d{4,8}$/);
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const schemas = {
  request: z.strictObject({ phone: mobile }),
  verify: z.strictObject({ phone: mobile, code, client: z.literal('mobile').optional() }),
  registerAccount: z.strictObject({ signupToken: token, displayName: z.string().trim().min(1).max(120),
    client: z.literal('mobile').optional() }),
  registerOwner: z.strictObject({ signupToken: token,
    ownerFullName: createUserAccount.shape.displayName.unwrap(), gymName: createGym.shape.name,
    email: createUserAccount.shape.email.optional(), gymContactPhone: contact.shape.phone,
    client: z.literal('mobile').optional() }),
  confirm: z.strictObject({ phone: mobile, code }),
  empty: z.strictObject({}),
};
function noStore(_req, res, next) { res.setHeader('Cache-Control', 'no-store'); next(); }
// Phone sign-in is for the mobile app: refresh tokens are returned in the body.
function mobileOnly(req, _res, next) {
  if (req.headers.origin) { const error = new Error('Origin not allowed.'); error.code = 'CORS_ORIGIN_DENIED'; return next(error); }
  return next();
}
const audit = (req) => ({ logger: req.log, requestId: req.id });
const send = (req, res, data) => res.json({ success: true, data, meta: { requestId: req.id } });
function tokens(req, res, status, result) {
  const data = { ...result };
  delete data.clientType; delete data.refreshExpiresAt;
  return send(req, res, { status, ...data });
}

/** Public: request a code, verify it to sign in, or create an owner account. */
function createPhoneAuthRouter({ otpService, authService, registrationService, linker }) {
  const router = Router();
  router.use(['/otp', '/phone'], noStore, mobileOnly);
  router.post('/otp/request', authLimiter(10), validate({ body: schemas.request }), async (req, res) => {
    send(req, res, await otpService.request({ phoneKey: req.validated.body.phone, purpose: 'signin' }));
  });
  router.post('/otp/verify', authLimiter(30), validate({ body: schemas.verify }), async (req, res) => {
    const { phone, code: entered } = req.validated.body;
    await otpService.verify({ phoneKey: phone, purpose: 'signin', code: entered });
    // Records a gym made for this number are linked before the session starts.
    const signedIn = await authService.signInVerifiedPhone(phone, 'mobile', audit(req),
      linker ? (userId) => linker.linkForPhone(userId) : undefined);
    if (signedIn) return tokens(req, res, 'signed_in', signedIn);
    // A new number: the ticket lets this person create an account for it.
    return send(req, res, { status: 'new_account', phone: displayPhone(phone), ...await otpService.issueSignupTicket(phone) });
  });
  // A member or trainer: an account for the verified phone, linked to any gym
  // records made for it. With none, they can ask a gym to let them join.
  router.post('/phone/register-account', authLimiter(5), validate({ body: schemas.registerAccount }), async (req, res) => {
    const user = await registrationService.registerAccountByPhone(req.validated.body);
    const linked = linker ? await linker.linkForPhone(user._id) : [];
    const session = await authService.startSession(user, 'mobile', audit(req));
    return tokens(req, res, 'signed_in', { ...session, linked });
  });
  router.post('/phone/register-owner', authLimiter(5), validate({ body: schemas.registerOwner }), async (req, res) => {
    const user = await registrationService.registerByPhone(req.validated.body);
    return tokens(req, res, 'signed_in', await authService.startSession(user, 'mobile', audit(req)));
  });
  return router;
}

/** Signed in: add or change the account's phone, or get a code to confirm a change. */
function createAccountPhoneRouter({ otpService, authService, UserAccount, linker }) {
  const router = Router();
  router.use(noStore);
  const auth = authenticate(authService);
  function fail(code) { const error = new Error('Phone change failed.'); error.code = code; throw error; }
  async function taken(phoneKey, userId) {
    return UserAccount.exists({ phoneKey, _id: { $ne: userId } });
  }
  router.post('/phone/request', authLimiter(10), auth, validate({ body: schemas.request }), async (req, res) => {
    const { phone } = req.validated.body;
    // Say so before sending an SMS that could never be used.
    if (await taken(phone, req.auth.user._id)) fail('PHONE_ALREADY_REGISTERED');
    send(req, res, await otpService.request({ phoneKey: phone, purpose: 'phone-change', userId: req.auth.user._id }));
  });
  router.post('/phone/confirm', authLimiter(20), auth, validate({ body: schemas.confirm }), async (req, res) => {
    const { phone, code: entered } = req.validated.body;
    await otpService.verify({ phoneKey: phone, purpose: 'phone-change', code: entered, userId: req.auth.user._id });
    try {
      const updated = await UserAccount.updateOne({ _id: req.auth.user._id, status: 'active' },
        { $set: { phone: displayPhone(phone), phoneKey: phone, phoneVerifiedAt: new Date() } }, { runValidators: true });
      if (updated.matchedCount !== 1) fail('INVALID_AUTHENTICATION');
    } catch (error) {
      if (error.code === 11000) fail('PHONE_ALREADY_REGISTERED');
      throw error;
    }
    const linked = linker ? await linker.linkForPhone(req.auth.user._id) : [];
    send(req, res, { phone: displayPhone(phone), phoneVerified: true, linked });
  });
  // "Check again": links records a gym added for this verified phone since.
  router.post('/link-profiles', authLimiter(20), auth, validate({ body: schemas.empty }), async (req, res) => {
    send(req, res, { linked: linker ? await linker.linkForPhone(req.auth.user._id) : [] });
  });
  router.post('/confirm-code', authLimiter(10), auth, validate({ body: schemas.empty }), async (req, res) => {
    const user = req.auth.user;
    if (!user.phoneKey || !user.phoneVerifiedAt) fail('PHONE_NOT_VERIFIED');
    send(req, res, await otpService.request({ phoneKey: user.phoneKey, purpose: 'confirm', userId: user._id }));
  });
  return router;
}

module.exports = { createPhoneAuthRouter, createAccountPhoneRouter };
