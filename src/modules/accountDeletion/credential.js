const { z } = require('zod');
const { verifyPassword } = require('../auth/password');

/** In the app, deletion is confirmed with the password or, without one, a code sent to the phone. */
const appCredential = {
  currentPassword: z.string().min(1).max(128).optional(),
  otpCode: z.string().regex(/^\d{4,8}$/).optional(),
};
const exactlyOne = (value) => (value.currentPassword === undefined) !== (value.otpCode === undefined);

/** Accepts the older plain-password argument as well as { currentPassword } or { otpCode }. */
async function credentialMatches(user, credential, otpService) {
  const given = typeof credential === 'string' ? { currentPassword: credential } : credential ?? {};
  if (!user) return false;
  if (typeof given.currentPassword === 'string') {
    return given.currentPassword.length <= 128 && verifyPassword(user.passwordHash, given.currentPassword);
  }
  if (typeof given.otpCode === 'string' && otpService) return otpService.confirmUser(user, { otpCode: given.otpCode });
  return false;
}

module.exports = { appCredential, exactlyOne, credentialMatches };
