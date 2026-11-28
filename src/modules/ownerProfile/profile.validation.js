const { z } = require('zod');
const { name, contact } = require('../gyms/gym.validation');
const phone = contact.shape.phone.unwrap();
const optionalPhone = z.union([phone, z.literal('')]);
const optionalEmail = z.union([z.email().max(254), z.literal('')]);
const updateProfile = z.strictObject({
  displayName: z.string().trim().min(1).max(120),
  // Empty removes the email; allowed only when the account has a verified phone.
  email: z.union([z.email().max(254), z.literal('')]).transform((value) => value.trim().toLowerCase()),
  phone: optionalPhone,
  gymName: name,
  gymContactPhone: optionalPhone,
  gymContactEmail: optionalEmail,
  currentPassword: z.string().min(1).max(128).optional(),
  // For accounts without a password: a code sent to the verified phone.
  otpCode: z.string().regex(/^\d{4,8}$/).optional(),
}).refine((value) => !(value.currentPassword && value.otpCode), 'Send a password or a code, not both');
module.exports = { updateProfile };
