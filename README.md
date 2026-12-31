# mexican-train-scoreboard
## Addresses

| Address | File |
|---|---|
| `/` (and `/about`) | `about/index.html`, the marketing page |
| `/play` | `index.html`, the game |
| `/tv` | `tv/index.html`, the TV scoreboard |

The first two are rewrites in `netlify.toml`. A script at the top of the marketing page sends old game links,
the iPhone app, home screen icons and returning players on to `/play`.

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
| `STRIPE_PRICE_ID_FOUNDER` | optional | `price_...` for the $4.99 Founding Player price (otherwise an inline $4.99) |
| `STRIPE_PRICE_ID_STANDARD` | optional | `price_...` for the $7.99 standard price (otherwise an inline $7.99) |
| `STRIPE_PRICE_ID_FOUNDER_LIVE`, `STRIPE_PRICE_ID_STANDARD_LIVE` | optional | live-mode price IDs, used instead of the two above when the key is `sk_live_` (so previews keep test prices) |
| `STRIPE_MANAGED_PAYMENTS` | optional | `true` = Managed Payments everywhere, `live` = only with the live key |
| `FOUNDER_LIMIT` | optional | Founding Player sales before switching to standard (default 200) |
| `FOUNDERS_OPEN` | optional | set `false` to end Founding Player early (App Store launch) |

The app asks the `price` function which price is current; founder sales are counted at `meta/foundersSold`.

Firebase console: Authentication > Sign-in method > Email/Password > turn on **Email link (passwordless sign-in)**,
and make sure the site's domain is under Authentication > Settings > Authorized domains.

## iOS app

`mobile/` holds the Capacitor iPhone app that wraps this site and sells Game Night+ through Apple
in-app purchase (RevenueCat -> `confirm-iap` / `revenuecat-webhook` -> the same `entitlements/{uid}`).
See `mobile/README.md` for building and the RevenueCat/App Store settings.

Tests: `npm install && npm test` (no keys needed; Stripe and Firebase are faked).
Stripe test card: 4242 4242 4242 4242, any future date, any CVC.
