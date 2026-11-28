const { createHash } = require('node:crypto');

const digest = (value) => createHash('sha256').update(value).digest('hex');
function unavailable() { const error = new Error('OTP delivery failed.'); error.code = 'OTP_DELIVERY_UNAVAILABLE'; return error; }

/**
 * BLACKSMS makes and checks the code itself (/getotp and /validateotp), so no
 * DLT template is needed. The key is sent as a header only, never in a URL.
 */
function createBlackSmsProvider({ apiKey, baseUrl = 'https://blacksms.in', fetchImpl = fetch, timeoutMs = 10000, logger }) {
  async function call(path, body) {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${path}`, { method: 'POST', redirect: 'error',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json',
          Authorization: `Bearer ${apiKey}`, api_key: apiKey },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      // Network details can include the URL; log only that it failed.
      logger?.warn({ path }, 'OTP provider unreachable');
      throw unavailable();
    }
    let json = null;
    try { json = await response.json(); } catch { /* reported below */ }
    if (!json || typeof json.status !== 'string') {
      logger?.warn({ path, status: response.status }, 'OTP provider returned an unexpected response');
      throw unavailable();
    }
    return { ok: response.ok, status: json.status.toUpperCase() };
  }
  return {
    name: 'blacksms',
    async send(phoneKey) {
      const result = await call('/getotp', { mobileno: phoneKey });
      if (!result.ok || result.status !== 'SUCCESS') {
        logger?.warn({ provider: 'blacksms' }, 'OTP provider refused to send');
        throw unavailable();
      }
      return {};
    },
    async verify(phoneKey, code) {
      const result = await call('/validateotp', { mobileno: phoneKey, otp: code });
      // The provider answers 200 with FAILED for a wrong or expired code.
      return result.status === 'SUCCESS';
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
  if (otp.provider === 'blacksms') return createBlackSmsProvider({ apiKey: otp.blackSmsApiKey, ...options });
  if (otp.provider === 'test') return createTestProvider();
  return null;
}

module.exports = { createOtpProvider, createBlackSmsProvider, createTestProvider, digest };
