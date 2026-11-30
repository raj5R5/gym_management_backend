const { readFileSync } = require('node:fs');

// Firebase answers these for a token that will never work again.
const DEAD = new Set(['messaging/registration-token-not-registered', 'messaging/invalid-registration-token',
  'messaging/invalid-argument']);

/**
 * Sends through Firebase Cloud Messaging with the project's service account.
 * The credential file lives outside the project; its contents are never logged.
 */
function createFcmSender({ credentialsFile, logger,
  firebaseApp = require('firebase-admin/app'), firebaseMessaging = require('firebase-admin/messaging') }) {
  let messaging;
  function client() {
    if (messaging) return messaging;
    const credential = JSON.parse(readFileSync(credentialsFile, 'utf8'));
    const app = firebaseApp.getApps().find((existing) => existing.name === 'muscledesk')
      ?? firebaseApp.initializeApp({ credential: firebaseApp.cert(credential) }, 'muscledesk');
    messaging = firebaseMessaging.getMessaging(app);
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
      const codes = new Set();
      response.responses.forEach((result, index) => {
        if (result.success) return;
        codes.add(result.error?.code ?? 'unknown');
        if (DEAD.has(result.error?.code)) dead.push(tokens[index]);
      });
      // Firebase's error codes say why; they contain no IDs or message text.
      if (response.failureCount) logger?.warn({ failed: response.failureCount, codes: [...codes] }, 'Some pushes failed');
      return { dead, sent: response.successCount, failed: response.failureCount, codes: [...codes] };
    },
  };
}

function createPushSender(config, options = {}) {
  const push = config.push ?? { provider: 'disabled' };
  if (push.provider === 'fcm') return createFcmSender({ credentialsFile: push.credentialsFile, ...options });
  return null;
}

module.exports = { createPushSender, createFcmSender };
