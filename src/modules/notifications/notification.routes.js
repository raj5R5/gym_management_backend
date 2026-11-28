const { Router } = require('express');
const authenticate = require('../../middleware/authenticate');
const validate = require('../../middleware/validate');
const { gymParams } = require('../gyms/gym.validation');

function createNotificationRouter(service, authService, authorization) {
  const router = Router({ mergeParams: true });
  const guard = [authenticate(authService), validate({ params: gymParams }),
    authorization.requireGymAccess, authorization.requireRoles('admin')];
  router.get('/', ...guard, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const data = await service.list(req.auth, req.authorization);
    res.json({ success: true, data, meta: { requestId: req.id } });
  });
  router.post('/seen', ...guard, async (req, res) => {
    const data = await service.markSeen(req.auth, req.authorization);
    res.json({ success: true, data, meta: { requestId: req.id } });
  });
  return router;
}
module.exports = { createNotificationRouter };
