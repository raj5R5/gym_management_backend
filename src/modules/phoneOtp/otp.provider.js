const { createHash, randomInt, timingSafeEqual } = require('node:crypto');

const digest = (value) => createHash('sha256').update(value).digest('hex');
function unavailable() { const error = new Error('OTP delivery failed.'); error.code = 'OTP_DELIVERY_UNAVAILABLE'; return error; }

/** Provider wording for logs: no digits, so no codes or phone numbers, and short. */
const safeReason = (value) => String(value ?? '').replace(/[0-9]/g, '#').slice(0, 120);

/**
 * This server makes the code and BLACKSMS delivers it (POST /sms), so the
 * code is checked here against a stored digest. Its /getotp route returned
 * 502 for real numbers. The key is sent as a header only, never in a URL.
 */
function createBlackSmsProvider({ apiKey, senderId, baseUrl = 'https://blacksms.in', fetchImpl = fetch,
  timeoutMs = 15000, logger, makeCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0') }) {
  const codeDigest = (phoneKey, code) => digest(`${phoneKey}:${code}`);
  return {
    name: 'blacksms',
    async send(phoneKey) {
      if (!senderId) {
        logger?.warn('OTP provider has no sender ID: set BLACKSMS_SENDER_ID');
        throw unavailable();
      }
      const code = makeCode();
      let response;
      try {
        response = await fetchImpl(`${baseUrl}/sms`, { method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: apiKey },
          body: JSON.stringify({ sender_id: senderId, variables_values: code, numbers: phoneKey }),
          signal: AbortSignal.timeout(timeoutMs) });
      } catch {
        // Network details can include the URL; log only that it failed.
        logger?.warn({ path: '/sms' }, 'OTP provider unreachable');
        throw unavailable();
      }
      let json = null;
      try { json = await response.json(); } catch { /* reported below */ }
      if (!json || typeof json !== 'object') {
        logger?.warn({ path: '/sms', status: response.status }, 'OTP provider returned an unexpected response');
        throw unavailable();
      }
      if (!response.ok || json.status !== 1) {
        logger?.warn({ path: '/sms', status: response.status, reason: safeReason(json.message) }, 'OTP provider refused to send');
        throw unavailable();
      }
      return { codeDigest: codeDigest(phoneKey, code) };
    },
    async verify(phoneKey, code, record) {
      const expected = Buffer.from(record?.codeDigest ?? '', 'hex');
      const given = Buffer.from(codeDigest(phoneKey, code), 'hex');
      return expected.length === given.length && timingSafeEqual(expected, given);
    },
  };
}

/** Development and tests: no SMS is sent and the code is always 123456. */
function createTestProvider() {
  return {
    name: 'test',
    async send() { return { codeDigest: digest('123456') }; },
    async verify(_phoneKey, code, record) { return record?.codeDigest === digest(code); },
  };
}

function createOtpProvider(config, options = {}) {
  const otp = config.otp ?? { provider: 'disabled' };
  if (otp.provider === 'blacksms') {
    return createBlackSmsProvider({ apiKey: otp.blackSmsApiKey, senderId: otp.blackSmsSenderId, ...options });
  }
  if (otp.provider === 'test') return createTestProvider();
  return null;
}

module.exports = { createOtpProvider, createBlackSmsProvider, createTestProvider, digest };
