const { z } = require('zod');

/**
 * An Indian mobile number as its 10 digits, or null. Accepts the ways people
 * type it: "+91 98765 43210", "098765-43210", "919876543210", "9876543210".
 * Only Indian mobiles (starting 6–9) are accepted, which also stops SMS being
 * sent to premium or foreign numbers.
 */
function indianMobileKey(value) {
  if (typeof value !== 'string' || value.length > 25 || !/^[+0-9 ()-]+$/.test(value) || (value.match(/\+/g) ?? []).length > 1) return null;
  let digits = value.replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9][0-9]{9}$/.test(digits) ? digits : null;
}

/** How a verified mobile is stored on an account. */
const displayPhone = (key) => `+91${key}`;

const mobile = z.string().transform((value, context) => {
  const key = indianMobileKey(value);
  if (!key) { context.addIssue({ code: 'custom', message: 'Enter a 10-digit Indian mobile number' }); return z.NEVER; }
  return key;
});
const otpCode = z.string().regex(/^\d{4,8}$/);

module.exports = { indianMobileKey, displayPhone, mobile, otpCode };
