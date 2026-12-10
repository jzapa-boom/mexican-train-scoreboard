# mexican-train-scoreboard
## Firebase database rules

`database.rules.json` is the source of truth for the Realtime Database rules.
Paste it into Firebase console > Realtime Database > Rules (or `firebase deploy --only database`).

## Granting Game Night+ (Pro)

Pro is read only from `entitlements/{uid}` = `{ "pro": true }`. Users cannot write there;
set it from the Firebase console (for testing) or, later, from the payment webhook.

