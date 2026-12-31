# Usage analytics (PostHog)

The app sends a small set of anonymous events to PostHog so we can see how it's used.
It is **off until a key is set**: paste the PostHog Project API key (starts with `phc_`, public by design)
into `POSTHOG_KEY` near the top of `index.html`. Nothing is sent from localhost. Every event carries
`app_env` = `production` or `preview`, so filter Deploy Previews out of dashboards.

Privacy: no cookies (localStorage only), no autocapture, no session recording, no player names,
emails, photos or game codes; query strings are stripped from URLs. In PostHog project settings,
turn on "Discard client IP data".

| Event | When | Properties |
|---|---|---|
| `about_viewed` | marketing page (`/`, also `/about`) loads | `source` (the link's `utm_source`, else the referring site, else `direct`) |
| `about_engaged` | first tap, wheel or key press on the marketing page (filters out most bots) | `source` |
| `about_cta_clicked` | an "open the app" link on the marketing page is clicked | `button` (nav, hero, pricing, final, footer), `source` |
| `app_opened` | every app load | `visit_number`, `returning`, `days_since_first_visit`, `installed_app` |
| `game_created` | host creates a game | `players`, `start_pip`, `round_order`, `game_length`, `blank_value`, `is_pro` |
| `game_joined` | a phone picks a name / adds itself | `role` (host/player), `how`, `players`, `allow_host_score`, `is_pro` |
| `round_scored` | a new round score is submitted | `round_number`, `method` (tiles/camera), `for_other_player`, `players` |
| `score_edited` | an earlier score is changed | |
| `game_finished` | the last score of a game is submitted (once per game) | `players`, `rounds`, `start_pip` |
| `camera_opened` / `camera_counted` / `camera_failed` | Camera tab used | `is_pro` / `pips` |
| `paywall_viewed` | Game Night+ screen opened by the user | `trigger` (welcome, counter, gameover, profile, profile_photo, theme, menu_<screen>), `is_pro` |
| `checkout_started` | app calls `create-checkout` (Stripe) | |
| `purchase_completed` / `checkout_cancelled` | Stripe returns to `?checkout=success` / `cancel` | `product` |

`purchase_completed` is the buyer's return from Stripe. The Founding Player count (out of 200) should
be checked against Stripe payments, which are the source of truth.

## Marketing page

`about/index.html` (the main address) has its own copy of the PostHog setup (same key), so change the key in both places. To see which
post brought people in, tag the link: `https://mextrainscore.com/?utm_source=facebook-group`.
