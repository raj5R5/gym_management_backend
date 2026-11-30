# Push notifications

Phones get notifications even when the app is closed, through Firebase Cloud
Messaging (FCM). Android only for now; iPhone needs an Apple push key first.

## How it works

- After sign-in the app asks for notification permission (Android 13+),
  registers with Firebase and sends its Firebase Installation ID to
  `POST /api/v1/account/push-devices` `{ token, platform }`. Before sign-out it
  calls `POST /api/v1/account/push-devices/remove` `{ token }`. One ID belongs
  to one account; signing in as someone else on the same phone moves it.
- The server sends with `firebase-admin` (`sendEachForMulticast` with `fids`).
  IDs Firebase reports as dead are deleted. A failed push never fails the
  request that caused it, and nothing about tokens or message text is logged.
- Each push carries `data.route`, a screen inside the app that a tap opens.
  The app only follows routes under `/home`.

## What is sent

Daily, from 9 AM in the gym's timezone (checked every 15 minutes; one run per
gym per local day, recorded in `DailyPushRun`, so restarts never repeat it):

- **Owners**: one summary of what the notification centre lists, e.g.
  "2 memberships end soon · ₹6,400 to collect · 1 join request".
- **Members** with an app account: their plan ends in 3 days, ends today,
  or ended today.

Straight away:

- **Owners**: someone asked to join; a member reported a UPI payment.
- **The person who asked to join**: approved ("You are in!") or declined
  (with the owner's reason).

## Settings

```
PUSH_PROVIDER=fcm
FIREBASE_CREDENTIALS_FILE=/etc/muscledesk/firebase-admin.json
```

The file is the Firebase project's service account key (Project settings →
Service accounts → Generate new private key). Keep it outside the project,
readable only by the API's user (`chmod 600`), and never commit or paste it.
`PUSH_PROVIDER=disabled` (default) turns pushes off without errors.

The app needs `android/app/google-services.json` from the same Firebase
project, listing both `com.semgroup.gymmanagement` (release) and
`com.example.gym_management_app` (debug). It is kept out of git too.
