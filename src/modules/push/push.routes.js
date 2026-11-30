const { Router } = require('express');
const { z } = require('zod');
const authenticate = require('../../middleware/authenticate');
const validate = require('../../middleware/validate');
const { authLimiter } = require('../auth/auth.routes');

const token = z.string().min(20).max(4096).regex(/^[A-Za-z0-9_:.-]+$/);
const register = z.strictObject({ token, platform: z.enum(['android', 'ios']) });
const remove = z.strictObject({ token });

/** The signed-in phone registers for pushes, and removes itself at sign-out. */
function createPushDeviceRouter(service, authService) {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const auth = authenticate(authService);
  const send = (req, res, data) => res.json({ success: true, data, meta: { requestId: req.id } });
  router.post('/push-devices', authLimiter(30), auth, validate({ body: register }), async (req, res) =>
    send(req, res, await service.register(req.auth.user._id, req.validated.body.token, req.validated.body.platform)));
  router.post('/push-devices/remove', authLimiter(30), auth, validate({ body: remove }), async (req, res) =>
    send(req, res, await service.unregister(req.auth.user._id, req.validated.body.token)));
  return router;
}

module.exports = { createPushDeviceRouter };
