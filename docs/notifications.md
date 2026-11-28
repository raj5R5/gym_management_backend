# Notifications

`GET /api/v1/gyms/:gymId/notifications` (gym owner) lists what needs attention in
the gym today, built from live data on every request:

| kind | when | severity |
| --- | --- | --- |
| `expiring` | active plan ends within 7 days (not renewed ahead) | high when 2 days or less, else medium |
| `expired` | plan expired within the last 7 days | high |
| `dues` | any unpaid balance | high |
| `claim` | a member reported a UPI payment, pending | high |
| `followup` | enquiry follow-up due today (medium) or overdue (high) | |
| `birthday` | birthday today or tomorrow | low |
| `inactive` | active plan, no visit for 10+ days (weekly) | low |

Each item has a stable `key`, a `title` and `detail` to show, the `member` (or
`lead`) with phone for calls and WhatsApp, and `unread`. Items come urgent first.
The response also has `unread` (count) and `counts` per kind.

`POST /api/v1/gyms/:gymId/notifications/seen` marks everything listed now as read
for this owner. An item is unread again only when its key changes: a new balance,
a new follow-up date, another week away, next year's birthday.

Only "seen" is stored (collection `notificationseens`, one document per owner per
gym). No push service is involved; see the app for reminders.
