# Phone login, sign-up and recovery

Owners, trainers and members log in with a password and either a verified
Indian mobile number or an email address. Sign-up uses an SMS code to verify
the number before account creation. Email is optional for phone accounts.
People with legacy accounts created by SMS can use Forgot password to set
their first password. Existing email recovery is available under
`/api/v1/auth/password-recovery`.

## Endpoints

Public sign-up, mobile app only (requests with an `Origin` header are refused):

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| POST | `/api/v1/auth/otp/request` | `{ phone }` | `{ sent, resendAfterSeconds, expiresInSeconds }` |
| POST | `/api/v1/auth/otp/verify` | `{ phone, code }` | `{ status: 'account_exists' }` for an existing number, or `status: 'new_account'` with `phone`, `signupToken` and `expiresInSeconds` |
| POST | `/api/v1/auth/phone/register-account` | `{ signupToken, displayName, password }` | `status: 'signed_in'` with tokens, identity and linked gyms |
| POST | `/api/v1/auth/phone/register-owner` | `{ signupToken, ownerFullName, gymName, password, email?, gymContactPhone? }` | `status: 'signed_in'` with tokens and identity |

Public login and recovery:

| Method | Path | Body | Result |
| --- | --- | --- | --- |
| POST | `/api/v1/auth/login` | `{ phone, password, client? }` or `{ email, password, client? }` | Session and identity |
| POST | `/api/v1/auth/password-reset/phone/request` | `{ phone }` | HTTP 200 with `{ sent: true }` in `data` for valid requests, even when an SMS is skipped or delivery fails |
| POST | `/api/v1/auth/password-reset/phone/confirm` | `{ phone, code, password, client? }` | Replaces the password, revokes earlier sessions and returns a new login session |

Login requires exactly one identifier. Wrong credentials and unavailable
accounts return `INVALID_CREDENTIALS`. Passwords are 1–128 characters.
Reset requests send a code only to a verified number on an active account.
Confirm returns `INVALID_OTP` for wrong, expired or used codes. Mobile
responses carry the refresh token in JSON and authorized web clients receive
the same secure refresh cookie as login.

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
- One send per number and purpose every 60 seconds, with at most 5 per hour.
  Sign-up reports `OTP_RESEND_TOO_SOON` or `OTP_LIMIT_REACHED` (429) with
  `details.retryAfterSeconds`. Reset requests keep the same acceptance response
  when these send limits apply.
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

Legacy accounts without a password:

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
- `disabled` (default): sign-up code requests answer `OTP_DELIVERY_UNAVAILABLE`.
  Phone recovery requests still return a generic acceptance.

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
