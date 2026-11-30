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
  /**
   * Sends one message to every phone of these accounts.
   * Returns { phones, sent, failed, codes } and never throws.
   */
  async function deliver(userIds, message) {
    const result = { phones: 0, sent: 0, failed: 0, codes: [] };
    if (!sender || !userIds.length) return result;
    try {
      const devices = await PushDevice.find({ userId: { $in: userIds } }).select('token').limit(500).lean();
      result.phones = devices.length;
      if (!devices.length) return result;
      const tokens = devices.map((device) => device.token);
      const outcome = await sender.send(tokens, { ...message, data: Object.fromEntries(
        Object.entries(message.data ?? {}).map(([key, value]) => [key, String(value)])) });
      // Older senders return only the dead tokens.
      const dead = Array.isArray(outcome) ? outcome : outcome.dead;
      if (dead.length) await PushDevice.deleteMany({ token: { $in: dead } });
      return Array.isArray(outcome) ? { ...result, sent: tokens.length - dead.length }
        : { ...result, sent: outcome.sent, failed: outcome.failed, codes: outcome.codes };
    } catch (error) {
      // The code (e.g. app/invalid-credential, ENOENT) says why, without secrets.
      const code = error?.code ?? error?.errorInfo?.code ?? error?.name ?? 'unknown';
      logger?.warn({ kind: message.data?.kind, code: String(code).slice(0, 80) }, 'Push not sent');
      return { ...result, failed: result.phones, codes: [String(code).slice(0, 80)] };
    }
  }
  async function sendToUsers(userIds, message) { return (await deliver(userIds, message)).sent; }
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
  return { register, unregister, deliver, sendToUsers, notify, notifyOwners, enabled: Boolean(sender) };
}

module.exports = { createPushService };
