# mexican-train-scoreboard
## Firebase database rules

`database.rules.json` is the source of truth for the Realtime Database rules.
Paste it into Firebase console > Realtime Database > Rules (or `firebase deploy --only database`).

## Granting Game Night+ (Pro)

Pro is read only from `entitlements/{uid}` = `{ "pro": true }`. Users cannot write there;
set it from the Firebase console (for testing) or, later, from the payment webhook.

## Game Night+ payments (Stripe)

Flow: Upgrade button -> `create-checkout` (Stripe Checkout, $4.99 one-time) -> back to the app with
`?checkout=success` -> `confirm-checkout` writes `entitlements/{uid}.pro = true`. The optional
`stripe-webhook` does the same if the buyer closes the tab, and removes Pro on a full refund.
Buyers save Pro to an email with a Firebase email sign-in link; on another phone,
"Already bought?" sends a link and `restore-purchase` finds their paid checkout by that email.

Netlify environment variables (all deploy contexts):

| Variable | Needed | Value |
|---|---|---|
| `STRIPE_SECRET_KEY` | yes | Stripe Dashboard > Developers > API keys > Secret key (`sk_test_...` while testing) |
| `FIREBASE_SERVICE_ACCOUNT` | yes | Firebase console > Project settings > Service accounts > Generate new private key; paste the whole JSON file |
| `STRIPE_WEBHOOK_SECRET` | before going live | Stripe > Developers > Webhooks > Add endpoint `https://<site>/.netlify/functions/stripe-webhook`, events `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `charge.refunded`; copy the `whsec_...` |
| `STRIPE_PRICE_ID` | optional | a Stripe `price_...`; without it the checkout charges `PRICE_CENTS` (default 499) |

Change the price shown in the app with `GNP_PRICE` in `index.html`.

Firebase console: Authentication > Sign-in method > Email/Password > turn on **Email link (passwordless sign-in)**,
and make sure the site's domain is under Authentication > Settings > Authorized domains.

Tests: `npm install && npm test` (no keys needed; Stripe and Firebase are faked).
Stripe test card: 4242 4242 4242 4242, any future date, any CVC.
