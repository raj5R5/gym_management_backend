const { Router } = require('express');
const { z } = require('zod');
const authenticate = require('../../middleware/authenticate');
const validate = require('../../middleware/validate');
const { authLimiter } = require('../auth/auth.routes');
const { password } = require('../auth/auth.validation');

const changePassword = z.strictObject({ currentPassword: z.string().min(1).max(128), newPassword: password });
const confirmCode = z.strictObject({ code: z.string().regex(/^\d{6}$/) });

function createAccountSecurityRouter(service, authService) {
  const router = Router();
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const reply = (fn) => async (req, res) => res.json({ success: true, data: await fn(req), meta: { requestId: req.id } });
  router.post('/password', authLimiter(10), authenticate(authService), validate({ body: changePassword }),
    reply((req) => service.changePassword(req.auth, req.body)));
  router.get('/sessions', authenticate(authService), reply((req) => service.sessions(req.auth)));
  router.post('/sessions/sign-out-others', authLimiter(10), authenticate(authService),
    reply((req) => service.signOutOthers(req.auth)));
  router.post('/email-verification', authLimiter(5), authenticate(authService),
    reply((req) => service.sendVerification(req.auth)));
  router.post('/email-verification/confirm', authLimiter(20), authenticate(authService), validate({ body: confirmCode }),
    reply((req) => service.confirmVerification(req.auth, req.body)));
  return router;
}
module.exports = { createAccountSecurityRouter };
