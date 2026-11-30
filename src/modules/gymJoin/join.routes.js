const { Router } = require('express');
const { z } = require('zod');
const authenticate = require('../../middleware/authenticate');
const validate = require('../../middleware/validate');
const { authLimiter, userLimiter } = require('../auth/auth.routes');
const { objectId, gymParams } = require('../gyms/gym.validation');
const { roles, statuses } = require('./join.model');

const gymCode = z.string().trim().toUpperCase().regex(/^[A-HJ-NP-Z2-9]{6}$/);
const schemas = {
  lookup: z.strictObject({ code: gymCode }),
  qr: z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{32}$/) }),
  request: z.strictObject({ gymCode, role: z.enum(roles), name: z.string().trim().min(1).max(120) }),
  id: z.strictObject({ requestId: objectId }),
  gymRequest: gymParams.extend({ requestId: objectId }),
  list: z.strictObject({ status: z.enum(statuses).optional() }),
  reject: z.strictObject({ reason: z.string().trim().min(1).max(200).optional() }),
  empty: z.strictObject({}),
};
const send = (req, res, data, status = 200) => res.status(status).json({ success: true, data, meta: { requestId: req.id } });
function noStore(_req, res, next) { res.setHeader('Cache-Control', 'no-store'); next(); }

/** For the person joining: look up a gym code, ask to join, see and cancel requests. */
function createJoinRequestRouter(service, authService) {
  const router = Router();
  router.use(noStore);
  const auth = authenticate(authService);
  router.get('/lookup', authLimiter(30), auth, validate({ query: schemas.lookup }), async (req, res) =>
    send(req, res, await service.lookup(req.auth, req.validated.query.code)));
  router.get('/qr', auth, userLimiter(30), validate({ query: schemas.qr }), async (req, res) =>
    send(req, res, await service.lookupQr(req.auth, req.validated.query.code)));
  router.get('/', auth, async (req, res) => send(req, res, await service.mine(req.auth)));
  router.post('/', authLimiter(20), auth, validate({ body: schemas.request }), async (req, res) => {
    const result = await service.request(req.auth, req.validated.body);
    send(req, res, result, result.status === 'pending' ? 201 : 200);
  });
  router.post('/:requestId/cancel', auth, validate({ params: schemas.id, body: schemas.empty }), async (req, res) =>
    send(req, res, await service.cancel(req.auth, req.validated.params.requestId)));
  return router;
}

/** For the owner: the gym code, and the requests to approve or reject. */
function createGymJoinRouter(service, authService, authorization) {
  const router = Router({ mergeParams: true });
  // Mounted on /gyms/:gymId, so no router-wide middleware: other gym routes pass through.
  // One validate() per route: it replaces req.validated each time.
  const owner = (schemasFor) => [noStore, authenticate(authService), validate(schemasFor),
    authorization.requireGymAccess, authorization.requireRoles('admin')];
  router.get('/join-code', ...owner({ params: gymParams }), async (req, res) =>
    send(req, res, await service.joinCode(req.auth, req.authorization)));
  router.get('/check-in-qr', ...owner({ params: gymParams }), async (req, res) =>
    send(req, res, await service.checkInQr(req.auth, req.authorization)));
  router.post('/check-in-qr/reset', ...owner({ params: gymParams, body: schemas.empty }), async (req, res) =>
    send(req, res, await service.checkInQr(req.auth, req.authorization, { reset: true })));
  router.get('/join-requests', ...owner({ params: gymParams, query: schemas.list }), async (req, res) =>
    send(req, res, await service.list(req.auth, req.authorization, req.validated.query.status)));
  router.post('/join-requests/:requestId/approve', ...owner({ params: schemas.gymRequest, body: schemas.empty }),
    async (req, res) => send(req, res, await service.approve(req.auth, req.authorization, req.validated.params.requestId)));
  router.post('/join-requests/:requestId/reject', ...owner({ params: schemas.gymRequest, body: schemas.reject }),
    async (req, res) => send(req, res, await service.reject(req.auth, req.authorization, req.validated.params.requestId,
      req.validated.body.reason)));
  return router;
}

module.exports = { createJoinRequestRouter, createGymJoinRouter };
