const { Router } = require('express');
const { z } = require('zod');
const authenticate = require('../../middleware/authenticate');
const validate = require('../../middleware/validate');
const { gymParams } = require('../gyms/gym.validation');
const { authLimiter, userLimiter } = require('../auth/auth.routes');
const { checkIn, memberVisitParams, visitListQuery } = require('./visit.validation');

function createMemberVisitRouter(service, authService, authorization) {
  const router = Router({ mergeParams: true });
  router.use(authenticate(authService), validate({ params: gymParams }), authorization.requireGymAccess,
    authorization.requireRoles('admin'));
  router.use((_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); });
  const send = (req, res, data, status = 200) => res.status(status).json({ success: true, data, meta: { requestId: req.id } });
  router.post('/', authLimiter(120, 60 * 1000), validate({ body: checkIn }), async (req, res) => {
    const data = await service.checkIn(req.auth, req.authorization, req.validated.body);
    send(req, res, data, data.alreadyCheckedIn ? 200 : 201);
  });
  router.get('/today', validate({ query: visitListQuery }), async (req, res) =>
    send(req, res, await service.today(req.auth, req.authorization, req.query)));
  return router;
}

function createMemberVisitHistoryRouter(service, authService, authorization) {
  const router = Router({ mergeParams: true });
  router.get('/', authenticate(authService), validate({ params: memberVisitParams, query: visitListQuery }),
    authorization.requireGymAccess, authorization.requireRoles('admin'), async (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      const data = await service.memberHistory(req.auth, req.authorization, req.params.memberId, req.query);
      res.json({ success: true, data, meta: { requestId: req.id } });
    });
  return router;
}
/** A member scans the gym's QR to check in (6-hour gap between check-ins). */
function createSelfCheckInRouter(service, authService) {
  const router = Router();
  const body = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{32}$/) });
  router.post('/check-in', authenticate(authService), userLimiter(10, 60 * 1000), validate({ body }), async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const data = await service.checkInSelf(req.auth, req.validated.body.code);
    res.status(201).json({ success: true, data, meta: { requestId: req.id } });
  });
  return router;
}
module.exports = { createMemberVisitRouter, createMemberVisitHistoryRouter, createSelfCheckInRouter };
