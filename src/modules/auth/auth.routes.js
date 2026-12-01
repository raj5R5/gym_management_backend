const { Router } = require('express');
const { rateLimit } = require('express-rate-limit');
const validate = require('../../middleware/validate');
const authenticate = require('../../middleware/authenticate');
const schemas = require('./auth.validation');
const { createAuthController } = require('./auth.controller');
function limited(_req, _res, next) {
  const error = new Error('Too many requests.'); error.code = 'RATE_LIMITED'; next(error);
}
function authLimiter(limit, windowMs = 15 * 60 * 1000, handler = limited) {
  return rateLimit({ limit, windowMs, standardHeaders: 'draft-8', legacyHeaders: false, handler });
}
/**
 * Limits one signed-in account, not one network: a whole gym on the same
 * Wi-Fi shares an IP address. Use after authenticate().
 */
function userLimiter(limit, windowMs = 15 * 60 * 1000) {
  return rateLimit({ limit, windowMs, standardHeaders: 'draft-8', legacyHeaders: false,
    keyGenerator: (req) => `user:${req.auth.user._id}`,
    handler: limited });
}
function createAuthRouter(service, config, recoveryService) {
  const router = Router();
  const controller = createAuthController(service, config, recoveryService);
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  router.post('/login', authLimiter(30), validate({ body: schemas.login }), controller.login);
  router.post('/password-reset/phone/request', validate({ body: schemas.phoneResetRequest }),
    authLimiter(10, undefined, controller.acceptPhoneReset), controller.requestPhoneReset);
  router.post('/password-reset/phone/confirm', authLimiter(30), validate({ body: schemas.phoneResetConfirm }), controller.confirmPhoneReset);
  router.post('/refresh', authLimiter(60, 60 * 1000), validate({ body: schemas.refresh }), controller.refresh);
  router.post('/logout', validate({ body: schemas.refresh }), controller.logout);
  router.get('/me', authenticate(service), controller.me);
  return router;
}
module.exports = { createAuthRouter, authLimiter, userLimiter };
