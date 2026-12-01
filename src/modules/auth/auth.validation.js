const { z } = require('zod');
const { objectId } = require('../gyms/gym.validation');
const { mobile, otpCode } = require('../phoneOtp/phone');
// The owner chose no strength rules: any non-empty password up to 128 characters.
// The 128 cap matches sign-in and bounds Argon2 hashing work.
const password = z.string().min(1).max(128);
const client = z.enum(['web', 'mobile']).optional();
const login = z.strictObject({
  email: z.string().trim().pipe(z.email().max(254)).optional(),
  phone: mobile.optional(), password, client,
}).refine(({ email, phone }) => (email === undefined) !== (phone === undefined), {
  message: 'Enter exactly one of email or phone',
});
const phoneResetRequest = z.strictObject({ phone: mobile });
const phoneResetConfirm = z.strictObject({ phone: mobile, code: otpCode, password, client });
const credential = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const refresh = z.strictObject({ refreshToken: credential.optional() }).default({});
const provision = z.strictObject({ password });
const userParams = z.strictObject({ userId: objectId });
module.exports = { login, refresh, provision, userParams, password, phoneResetRequest, phoneResetConfirm };
