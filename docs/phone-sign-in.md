# Phone sign-in (OTP)

Owners, trainers and members can sign in with an Indian mobile number and a
one-time SMS code. Email is optional on accounts made this way. Email and
password sign-in keeps working for accounts that have them.

## Endpoints

Public, mobile app only (requests with an `Origin` header are refused):

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| POST | `/api/v1/auth/otp/request` | `{ phone }` | `{ sent, resendAfterSeconds, expiresInSeconds }` |
| POST | `/api/v1/auth/otp/verify` | `{ phone, code }` | `status: 'signed_in'` with tokens and identity, or `status: 'new_account'` with `signupToken` |
| POST | `/api/v1/auth/phone/register-owner` | `{ signupToken, ownerFullName, gymName, email?, gymContactPhone? }` | `status: 'signed_in'` with tokens and identity |

Signed in (`/api/v1/account`):

| Method | Path | Body | Purpose |
| --- | --- | --- | --- |
| POST | `/phone/request` | `{ phone }` | Send a code to a new number for this account |
| POST | `/phone/confirm` | `{ phone, code }` | Set the verified phone |
| POST | `/confirm-code` | `{}` | Send a code to the account's own phone, to confirm a sensitive change |

`phone` accepts the usual ways of writing an Indian mobile (`9876543210`,
`+91 98765 43210`, `098765-43210`). Only 10-digit numbers starting 6–9 are
accepted, which also stops SMS going to foreign or premium numbers.

## Limits (server side, whatever the provider)

- A code lasts 10 minutes and works once.
- 5 wrong tries use the code up.
- One send per number every 60 seconds; at most 5 per number per hour.
  `OTP_RESEND_TOO_SOON` / `OTP_LIMIT_REACHED` (429) carry `details.retryAfterSeconds`.
- Per-address limits: 10 requests and 30 verifies per 15 minutes.
- A sign-up ticket lasts 15 minutes, works once, and is used up in the same
  transaction that creates the account.
- Codes, keys and phone numbers are never logged.

## Accounts

`UserAccount` gains `phone` (`+91` and 10 digits), `phoneKey` (the 10 digits)
and `phoneVerifiedAt`. An account needs an email or a phone. Indexes:

- `account_email_unique`: unique on `normalizedEmail`, **partial** (string only),
  so accounts without email can coexist.
- `account_phone_unique`: unique on `phoneKey`, partial.

`/auth/me` returns `email` (or null), `phone` (verified only, or null),
`phoneVerified` and `hasPassword`.

Accounts without a password:

- Password change answers `PASSWORD_NOT_SET`; email verification without an
  email answers `EMAIL_NOT_SET`.
- Changing or removing the email in the owner profile, and account deletion,
  are confirmed with `otpCode` (from `/account/confirm-code`) instead of
  `currentPassword`. Exactly one of the two is accepted.
- An email can be removed only when a verified phone remains
  (`ACCOUNT_NEEDS_SIGN_IN_METHOD`). A changed email is no longer verified.
- Deletion of an account with no email completes without a completion email.

## Provider

`OTP_PROVIDER` chooses how codes are sent:

- `blacksms`: this server makes a random 6-digit code, stores only a digest
  bound to the number, and BLACKSMS delivers it (`POST /sms`). Needs
  `BLACKSMS_API_KEY` (sent as a header only) and `BLACKSMS_SENDER_ID`; without
  the sender ID codes are not sent and the log says so. BLACKSMS's own
  `/getotp` returned HTTP 502 for real numbers and is not used. Refusals are
  logged with BLACKSMS's reason, digits removed.
- `test`: no SMS; the code is always `123456`. Refused in production and staging.
- `disabled` (default): phone sign-in answers `OTP_DELIVERY_UNAVAILABLE`.

The provider is one module (`src/modules/phoneOtp/otp.provider.js`); a
branded DLT template sender can replace it without changing the limits above.

## Deploying

The email index changes shape, so run the identity index migration before
restarting the API (startup refuses to run with the old index):

```bash
npm run db:indexes
```

It drops the old full `account_email_unique` index and creates the partial
one plus `account_phone_unique`. Existing accounts are untouched.
