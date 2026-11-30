/**
 * Push notifications to people's phones. Best effort: a failed push never
 * fails the action that caused it, and is logged without tokens or content.
 */
function createPushService({ PushDevice, GymAccess, sender, logger, now = () => new Date() }) {
  async function register(userId, token, platform) {
    // A phone signed in as someone else now belongs to this account.
    await PushDevice.updateOne({ token }, { $set: { userId, platform, lastSeenAt: now() } }, { upsert: true });
    return { registered: true };
  }
  async function unregister(userId, token) {
    await PushDevice.deleteOne({ token, userId });
    return { removed: true };
  }
  /** Sends one message to every phone of these accounts. */
  async function sendToUsers(userIds, message) {
    if (!sender || !userIds.length) return 0;
    try {
      const devices = await PushDevice.find({ userId: { $in: userIds } }).select('token').limit(500).lean();
      if (!devices.length) return 0;
      const tokens = devices.map((device) => device.token);
      const dead = await sender.send(tokens, { ...message, data: Object.fromEntries(
        Object.entries(message.data ?? {}).map(([key, value]) => [key, String(value)])) });
      if (dead.length) await PushDevice.deleteMany({ token: { $in: dead } });
      return tokens.length - dead.length;
    } catch {
      logger?.warn({ kind: message.data?.kind }, 'Push not sent');
      return 0;
    }
  }
  /** Fire and forget: for pushes caused by a request that must not wait or fail. */
  function notify(userIds, message) {
    sendToUsers(userIds, message).catch(() => {});
  }
  /** Fire and forget, to everyone who runs this gym. */
  function notifyOwners(gymId, message) {
    if (!sender || !GymAccess) return;
    GymAccess.find({ gymId, role: 'admin', status: 'active' }).select('userId').lean()
      .then((rows) => sendToUsers(rows.map((row) => row.userId), message)).catch(() => {});
  }
  return { register, unregister, sendToUsers, notify, notifyOwners, enabled: Boolean(sender) };
}

module.exports = { createPushService };
