# Gym QR check-in

Members check themselves in by scanning the gym's QR with the app. Owners no
longer scan members; they can still check a member in by hand.

## The gym's QR

- `GET /api/v1/gyms/:gymId/check-in-qr` (owner) returns
  `{ qr: "muscledesk://gym/<code>", gymName, joinCode }`. The 32-character
  code is made on first use and stored as `Gym.checkInCode` (unique, not
  selected by default).
- `POST /api/v1/gyms/:gymId/check-in-qr/reset` makes a new code. Printed
  copies of the old QR stop working (`GYM_QR_NOT_RECOGNISED`).
- The app shows it, shares it as an image, and makes a printable PDF poster.

## Checking in

`POST /api/v1/me/check-in` `{ code }` (any signed-in account):

1. The code picks the gym (`GYM_QR_NOT_RECOGNISED` if unknown or replaced).
2. The person must be an active member of that gym (`NOT_A_MEMBER_HERE`), so a
   member of two gyms is checked in where they scanned.
3. The membership must be active; members cannot override this
   (`MEMBERSHIP_NOT_ACTIVE`, details as for owner check-in).
4. **6-hour rule**: at most one check-in per member every 6 hours, from any
   check-in (QR or owner). The slot is claimed atomically on
   `MemberProfile.lastCheckInAt` before the visit is saved, so quick double
   scans record one visit; a failed save gives the slot back.
   Too soon: 429 `CHECK_IN_TOO_SOON` with `details { lastCheckInAt, nextCheckInAt }`.

The visit is recorded with `method: 'qr'`. Owner check-in
(`POST /api/v1/gyms/:gymId/visits`) follows the same rule and answers
`alreadyCheckedIn: true` with the latest visit when it is too soon.

A day can now hold two visits (morning and evening). The old unique
`visit_member_day_unique` index is dropped at startup and replaced by a
plain `visit_member_day` index. Member home counts days, not visits.

## Joining by QR

`GET /api/v1/join-requests/qr?code=` (verified phone) returns
`{ gymName, joinCode }` for someone who is not in the gym yet, so the Join
screen can scan the same QR instead of typing the code.

## Member home

`visits` gains `calendarDays` (days visited in the last 20 weeks, for the
attendance calendar), `lastCheckInAt` and `nextCheckInAt`.
