# Account security

## Sign-in lockout
Five wrong passwords in a row for one email or phone number lock that identifier
for 15 minutes (`429 ACCOUNT_TEMPORARILY_LOCKED`). Unknown identifiers are
counted the same way, so a lock never reveals whether an account exists.
A successful login clears the count for the identifier used. Counts are stored
per normalized identifier digest (`loginthrottles`, expire after a day).
The per-IP limit on `/auth/login` still applies on top.

## Signed-in endpoints (`/api/v1/account`, bearer token)
| Method | Path | Body | Result |
| --- | --- | --- | --- |
| POST | `/password` | `currentPassword`, `newPassword` (same rules as sign-up) | `{ changed, otherSessionsEnded }`; this device stays signed in, every other session ends, a "password changed" email is sent |
| GET | `/sessions` | | active sessions: `clientType`, `signedInAt`, `lastUsedAt`, `current` |
| POST | `/sessions/sign-out-others` | | `{ otherSessionsEnded }` |
| POST | `/email-verification` | | emails a 6-digit code (15 minutes) |
| POST | `/email-verification/confirm` | `code` | `{ emailVerified: true }`; 5 wrong tries void the code |

`/auth/me` and sign-in responses include `user.emailVerified`.
Errors: `CURRENT_PASSWORD_INCORRECT`, `PASSWORD_UNCHANGED`, `EMAIL_ALREADY_VERIFIED`,
`INVALID_VERIFICATION_CODE`, `EMAIL_DELIVERY_UNAVAILABLE` (SMTP not configured).

Email uses the same Gmail SMTP settings as password recovery; no new settings.
