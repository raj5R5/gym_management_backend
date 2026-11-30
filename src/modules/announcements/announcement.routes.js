const { Router } = require('express');
const { z } = require('zod');
const authenticate = require('../../middleware/authenticate');
const validate = require('../../middleware/validate');
const { gymParams, objectId } = require('../gyms/gym.validation');
const { calendarDate } = require('../subscriptions/subscription.validation');
const { audiences } = require('./announcement.model');

const title = z.string().trim().min(1).max(80);
const empty = z.strictObject({});
const message = z.strictObject({ title, body: z.string().trim().min(1).max(1000), audience: z.enum(audiences),
  sendAt: z.iso.datetime({ offset: true }).optional() });
const holiday = z.strictObject({ title, startDate: calendarDate, endDate: calendarDate,
  extendPlans: z.boolean().default(false), announce: z.boolean().default(true) });

function createGymAnnouncementRouter(announcements, holidays, authService, authorization) {
  const router = Router({ mergeParams: true });
  const noStore = (_req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); };
  const owner = (schemas) => [noStore, authenticate(authService), validate({ params: gymParams, ...schemas }),
    authorization.requireGymAccess, authorization.requireRoles('admin')];
  const send = (req, res, data, status = 200) => res.status(status).json({ success: true, data, meta: { requestId: req.id } });

  router.get('/announcements', ...owner({ query: empty }), async (req, res) =>
    send(req, res, await announcements.list(req.authorization.gymId)));
  router.post('/announcements', ...owner({ body: message }), async (req, res) =>
    send(req, res, await announcements.create(req.authorization.gymId, req.validated.body), 201));
  router.post('/announcements/:announcementId/cancel', ...owner({ params: gymParams.extend({ announcementId: objectId }), body: empty }),
    async (req, res) => send(req, res, await announcements.cancel(req.authorization.gymId, req.validated.params.announcementId)));
  router.get('/holidays', ...owner({ query: empty }), async (req, res) =>
    send(req, res, await holidays.list(req.authorization.gymId)));
  router.post('/holidays', ...owner({ body: holiday }), async (req, res) =>
    send(req, res, await holidays.create(req.authorization.gymId, req.validated.body), 201));
  router.post('/holidays/:holidayId/cancel', ...owner({ params: gymParams.extend({ holidayId: objectId }), body: empty }),
    async (req, res) => send(req, res, await holidays.cancel(req.authorization.gymId, req.validated.params.holidayId)));
  return router;
}
module.exports = { createGymAnnouncementRouter };
