const { Router } = require('express');
const { z } = require('zod');
const authenticate = require('../../middleware/authenticate');
const validate = require('../../middleware/validate');
const { gymParams } = require('../gyms/gym.validation');
const { trainerParams } = require('../trainers/trainer.validation');

const empty = z.strictObject({});
const historyQuery = z.strictObject({
  days: z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(140)).prefault('30'),
});

function createTrainerVisitRouter(service, authService, authorization) {
  const router = Router();
  const guard = (params, query, role) => [authenticate(authService), validate({ params, query }),
    authorization.requireGymAccess, authorization.requireRoles(role)];
  const send = (req, res, data) => res.set('Cache-Control', 'no-store').json({ success: true, data, meta: { requestId: req.id } });
  router.get('/me/gyms/:gymId/trainer-home', ...guard(gymParams, empty, 'trainer'), async (req, res) =>
    send(req, res, await service.home(req.auth, req.authorization)));
  router.get('/me/gyms/:gymId/trainer-announcements', ...guard(gymParams, empty, 'trainer'), async (req, res) =>
    send(req, res, await service.trainerAnnouncements(req.auth, req.authorization)));
  router.get('/gyms/:gymId/trainers/:trainerId/visits', ...guard(trainerParams, historyQuery, 'admin'), async (req, res) =>
    send(req, res, await service.history(req.auth, req.authorization, req.validated.params.trainerId, req.validated.query.days)));
  return router;
}
module.exports = { createTrainerVisitRouter };
