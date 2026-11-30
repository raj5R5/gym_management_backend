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
    const payload = { ...message, data: Object.fromEntries(
      Object.entries(message.data ?? {}).map(([key, value]) => [key, String(value)])) };
    const codes = new Set();
    function warn(error) {
      const code = String(error?.code ?? error?.errorInfo?.code ?? error?.name ?? 'unknown').slice(0, 80);
      codes.add(code);
      logger?.warn({ kind: message.data?.kind ?? message.data?.type, code }, 'Push not sent');
    }
    const filter = { userId: { $in: userIds } };
    // Firebase accepts 500 devices per multicast. A gym can have more devices than users.
    try {
      for (;;) {
        const devices = await PushDevice.find(filter).select('token').sort({ _id: 1 }).limit(500).lean();
        if (!devices.length) break;
        const tokens = devices.map((device) => device.token);
        result.phones += tokens.length;
        let dead = [];
        try {
          const outcome = await sender.send(tokens, payload);
          dead = Array.isArray(outcome) ? outcome : outcome.dead;
          result.sent += Array.isArray(outcome) ? tokens.length - dead.length : outcome.sent;
          result.failed += Array.isArray(outcome) ? dead.length : outcome.failed;
          for (const code of outcome.codes ?? []) codes.add(code);
        } catch (error) { result.failed += tokens.length; warn(error); }
        if (dead.length) await PushDevice.deleteMany({ token: { $in: dead } });
        if (devices.length < 500) break;
        filter._id = { $gt: devices.at(-1)._id };
      }
    } catch (error) { warn(error); }
    return { ...result, codes: [...codes] };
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
