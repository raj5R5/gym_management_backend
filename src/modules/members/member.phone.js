/**
 * The key that makes a member's phone number unique within a gym.
 * Digits only, and the last 10 digits when longer, so "+91 98765 43210",
 * "098765 43210" and "9876543210" are the same number.
 */
function memberPhoneKey(phone) {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length > 10 ? digits.slice(-10) : digits;
}

module.exports = { memberPhoneKey };
