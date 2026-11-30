const { readFileSync } = require('node:fs');

// Firebase answers these for a token that will never work again.
const DEAD = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token',
  'messaging/invalid-argument']);

/**
 * Sends through Firebase Cloud Messaging with the project's service account.
 * The credential file lives outside the project; its contents are never logged.
 */
function createFcmSender({ credentialsFile, logger, admin = require('firebase-admin') }) {
  let messaging;
  function client() {
    if (messaging) return messaging;
    const credential = JSON.parse(readFileSync(credentialsFile, 'utf8'));
    const app = admin.apps.find((existing) => existing?.name === 'muscledesk')
      ?? admin.initializeApp({ credential: admin.credential.cert(credential) }, 'muscledesk');
    messaging = admin.messaging(app);
    return messaging;
  }
  return {
    name: 'fcm',
    /** Returns the tokens Firebase says are dead. */
    async send(tokens, { title, body, data = {} }) {
      // The app registers its Firebase Installation ID (FID), the current
      // direct-send target; "token" here means that ID.
      const response = await client().sendEachForMulticast({
        fids: tokens, notification: { title, body }, data,
        android: { priority: 'high', notification: { channelId: 'muscledesk_alerts' } },
      });
      const dead = [];
      response.responses.forEach((result, index) => {
        if (!result.success && DEAD.has(result.error?.code)) dead.push(tokens[index]);
      });
      if (response.failureCount > dead.length) logger?.warn({ failed: response.failureCount - dead.length }, 'Some pushes failed');
      return dead;
    },
  };
}

function createPushSender(config, options = {}) {
  const push = config.push ?? { provider: 'disabled' };
  if (push.provider === 'fcm') return createFcmSender({ credentialsFile: push.credentialsFile, ...options });
  return null;
}

module.exports = { createPushSender, createFcmSender };
