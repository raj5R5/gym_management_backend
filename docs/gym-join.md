# Joining a gym (members and trainers)

People verify their phone during sign-up and log in with a password. See
[`phone-sign-in.md`](phone-sign-in.md).

## 1. The gym already added their number: automatic link

For an account with a verified phone, **active, unlinked**
member and trainer record with that number (`phoneKey`, last 10 digits) in an
active gym is linked to the account and given gym access (`member` /
`trainer`). This runs:

- at `POST /auth/phone/register-account` (new member/trainer account),
- at phone/password login (`POST /auth/login` with `phone`),
- after a successful phone password reset,
- after `POST /account/phone/confirm` (adding a phone to an account),
- at `POST /account/link-profiles` ("Check again" in the app).

Never linked: a record already linked to another account, an inactive record,
an under-18 member, a record in an inactive gym, or a gym where the account
already has access (an owner keeps their admin access). Each link is one
transaction; the set-once `userId` is written only while still empty.

`POST /auth/phone/register-account` `{ signupToken, displayName, password }` returns the
session (as sign-in) plus `linked: [{ gymId, gymName, role }]`. With nothing
linked the account has no gym yet.

## 2. Anyone else: join requests

Each gym has a 6-character `joinCode` (letters and digits without 0/O/1/I),
made the first time the owner asks for it; the gym QR will carry it.

Signed-in, verified phone required (`PHONE_NOT_VERIFIED` otherwise):

| Method | Path | Body / query | Result |
| --- | --- | --- | --- |
| GET | `/api/v1/join-requests/lookup` | `?code=` | `{ gymName }` |
| POST | `/api/v1/join-requests` | `{ gymCode, role, name }` | `status: 'pending'` with the request, or `status: 'linked'` when the gym already had the number |
| GET | `/api/v1/join-requests` | | the asker's last 20 requests |
| POST | `/api/v1/join-requests/:id/cancel` | `{}` | cancels a pending request |

Owner (admin of the gym):

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/v1/gyms/:gymId/join-code` | `{ joinCode, gymName }` |
| GET | `/api/v1/gyms/:gymId/join-requests?status=pending` | requests |
| POST | `/api/v1/gyms/:gymId/join-requests/:id/approve` | links or creates the record, grants access |
| POST | `/api/v1/gyms/:gymId/join-requests/:id/reject` | `{ reason? }` the asker sees |

Approval, in one transaction: a member record with the asker's phone is linked
(or a new one created with an `M0001`-style code and a verified phone); for
trainers, likewise with a new `T0001`-style code. One pending request per
person per gym (`JOIN_REQUEST_PENDING`). Pending requests also appear in the
owner's notifications as kind `join`.

## 3. The owner checks a member's phone

While adding a member (new or existing), before saving:
`POST /api/v1/gyms/:gymId/phone-checks` `{ phone }` texts the member a code
(refused with `DUPLICATE_MEMBER_PHONE` before any SMS when the gym already has
the number); `.../phone-checks/confirm` `{ phone, code }` records a check for
that gym and number for one hour. Saving a member with that number in that
gym within the hour (any create path) uses the check up and sets
`phoneVerifiedAt`. The app lets the owner skip this for a member who is not
present.

For members saved without a check:

`POST /api/v1/gyms/:gymId/members/:memberId/phone-verification` texts the
member a code; `.../confirm` `{ code }` marks `phoneVerifiedAt` if the number
has not changed meanwhile. Editing a member to a different number clears it.
Members and member summaries expose `phoneVerified`.

## Identity

`/auth/me` gym access entries include `gymName`, so a member of more than one
gym can switch between them.

## Deploying

No migration step: trainer phone keys are backfilled at startup, new indexes
(`member_phone`, `trainer_phone`, `gym_join_code_unique`, join request
indexes) are created at startup.
