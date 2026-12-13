# iOS app (Capacitor)

The iPhone app is a thin native shell around the live web app
(`https://mexican-train-scoreboard.netlify.app`). Every web deploy updates the app's
screens; only native changes (icon, permissions, plugins) need a new App Store build.

- `capacitor.config.json`: bundle ID `com.zailimitless.mexicantrain`, the site URL, the offline page.
- `www/offline.html`: shown when the phone has no internet.
- `ios/App/App.xcodeproj`: the Xcode project (Swift Package Manager, no CocoaPods).
- Purchases: `@revenuecat/purchases-capacitor`. In the app, `index.html` sees `window.Capacitor`
  and sells Game Night+ with Apple in-app purchase instead of Stripe, then calls
  `/.netlify/functions/confirm-iap`, which asks RevenueCat and writes `entitlements/{uid}`
  (the same place Stripe purchases go). Email sign-in is hidden in the app (its links open
  Safari); "Restore purchases" replaces it.

## Build on a Mac

Needs Xcode 26+ and Node 24+ (nodejs.org, LTS).

```sh
git clone https://github.com/jzapa-boom/mexican-train-scoreboard.git
cd mexican-train-scoreboard/mobile
npm install
open ios/App/App.xcodeproj
```

In Xcode: click **App** (blue icon, top left) > **Signing & Capabilities** > Team = your
developer account. Pick an iPhone
or "Any iOS Device", then **Product > Archive** > **Distribute App** > **App Store Connect** >
Upload. The build shows up in TestFlight in about 15 minutes.

Bump the build number (App target > General > Build) for every new upload.

After changing `capacitor.config.json` or adding a plugin: `npx cap sync ios`.

## App Store Connect / RevenueCat settings the code expects

| Where | Setting | Value |
|---|---|---|
| App Store Connect | In-app purchase type / Product ID | Non-Consumable / `gamenightplus_lifetime` |
| RevenueCat | Entitlement identifier | `pro` (product above attached to it) |
| Netlify env | `REVENUECAT_IOS_KEY` | RevenueCat public Apple API key (`appl_...`) |
| Netlify env (secret) | `REVENUECAT_SECRET_KEY` | RevenueCat secret API key (`sk_...`) |
| Netlify env (secret, optional) | `REVENUECAT_WEBHOOK_AUTH` | random string, also pasted as the RevenueCat webhook's Authorization header; webhook URL `https://mexican-train-scoreboard.netlify.app/.netlify/functions/revenuecat-webhook` (turns Pro off after Apple refunds) |
| Netlify env (optional) | `IAP_PRODUCT_ID`, `REVENUECAT_ENTITLEMENT` | only if you use other IDs than above |
