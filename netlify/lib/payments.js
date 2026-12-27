// Game Night+ payments: Stripe Checkout -> entitlements/{uid}.pro in Firebase RTDB.
// Pure logic with injected dependencies (stripe, auth, db) so it can be tested without network.
//
// Env vars (Netlify > Site configuration > Environment variables):
//   STRIPE_SECRET_KEY        required  sk_test_... (test mode) or sk_live_...
//   FIREBASE_SERVICE_ACCOUNT required  the service-account JSON from Firebase (raw JSON or base64)
//   STRIPE_PRICE_ID_FOUNDER  optional  price_... for Founding Player ($4.99); else inline 499 cents
//   STRIPE_PRICE_ID_STANDARD optional  price_... for the standard price ($7.99); else inline 799 cents
//   STRIPE_PRICE_ID_FOUNDER_LIVE / STRIPE_PRICE_ID_STANDARD_LIVE
//                            optional  live-mode price IDs, used instead of the two above when the key is sk_live_
//   FOUNDER_LIMIT            optional  default 200 Founding Player sales, then the standard price
//   FOUNDERS_OPEN            optional  set to "false" to end Founding Player early (App Store launch)
//   STRIPE_MANAGED_PAYMENTS  optional  "true" = Stripe is merchant of record (Managed Payments);
//                                      "live" = only when the key is sk_live_
//   STRIPE_WEBHOOK_SECRET    optional  whsec_... ; enables the webhook (backup for closed tabs, refunds)

const TIERS = {
  founder:  { name: "Game Night+ · Founding Player", cents: 499, label: "$4.99", priceEnv: "STRIPE_PRICE_ID_FOUNDER" },
  standard: { name: "Game Night+", cents: 799, label: "$7.99", priceEnv: "STRIPE_PRICE_ID_STANDARD" },
};
const APP_TAG = "mxt-gamenightplus";

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(status, body) {
  return { statusCode: status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }, body: JSON.stringify(body) };
}

// Wrap a handler: turn HttpError into a JSON response, hide other errors.
function wrap(fn) {
  return async (event) => {
    try {
      return json(200, await fn(event));
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message });
      console.error("payments error:", e && e.stack || e);
      // A short error code (no details) so problems can be diagnosed from the app.
      return json(500, { error: "Something went wrong. Please try again.", code: String((e && (e.code || e.type || e.name)) || "error").slice(0, 60) });
    }
  };
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body;
  try { return JSON.parse(raw); } catch { throw new HttpError(400, "Bad request"); }
}

function header(event, name) {
  const h = event.headers || {};
  return h[name] ?? h[name.toLowerCase()] ?? Object.entries(h).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
}

async function requireUser(event, auth) {
  const m = /^Bearer (.+)$/.exec(header(event, "authorization") || "");
  if (!m) throw new HttpError(401, "Not signed in");
  try { return await auth.verifyIdToken(m[1]); }
  catch { throw new HttpError(401, "Sign-in expired. Please refresh the page."); }
}

// Only trust our own site as the redirect target: the production URL, or one of its
// deploy previews / branch deploys (<name>--<site>.netlify.app). Netlify's URL and
// DEPLOY_PRIME_URL are build-time only, so the site host can also come from SITE_URL.
const DEFAULT_SITE = "https://mexican-train-scoreboard.netlify.app";
// Custom domain(s) that serve the same site.
const OWN_ORIGINS = ["https://mextrainscore.com", "https://www.mextrainscore.com"];
function siteOrigin(event, env) {
  const fromHeader = header(event, "origin") || "";
  const site = env.SITE_URL || env.URL || DEFAULT_SITE;
  const host = new URL(site).host;
  const allowed = [site, DEFAULT_SITE, ...OWN_ORIGINS, env.DEPLOY_PRIME_URL, env.DEPLOY_URL, "http://localhost:8888"].filter(Boolean);
  if (allowed.includes(fromHeader)) return fromHeader;
  if (fromHeader.startsWith("https://") && /^[a-z0-9-]+--/.test(fromHeader.slice(8)) && fromHeader.slice(8).replace(/^[a-z0-9-]+--/, "") === host) return fromHeader;
  return site;
}

function isPaid(session) {
  return session && session.status === "complete" && (session.payment_status === "paid" || session.payment_status === "no_payment_required");
}

// Founding Player is open until FOUNDER_LIMIT sales or FOUNDERS_OPEN=false.
async function currentTier(db, env) {
  if (String(env.FOUNDERS_OPEN || "").toLowerCase() === "false") return "standard";
  const limit = parseInt(env.FOUNDER_LIMIT || "200", 10);
  const sold = (await db.ref("meta/foundersSold").once("value")).val() || 0;
  return sold < limit ? "founder" : "standard";
}

async function grant(db, uid, info) {
  const before = (await db.ref(`entitlements/${uid}/pro`).once("value")).val();
  const founder = info.tier === "founder";
  await db.ref(`entitlements/${uid}`).update({
    pro: true,
    source: info.source || "stripe",
    tier: info.tier || null,
    ...(founder ? { founder: true } : {}),
    sessionId: info.sessionId || null,
    ...(info.transactionId ? { transactionId: info.transactionId } : {}),
    email: info.email || null,
    grantedAt: Date.now(),
  });
  // Count each new Founding Player once (confirm + webhook may both arrive).
  if (founder && before !== true && info.countSale !== false) {
    await db.ref("meta/foundersSold").transaction((n) => (n || 0) + 1);
  }
}

// GET /.netlify/functions/price -> { tier, label, founderSpotsLeft }
async function getPrice(event, { db, env }) {
  const tier = await currentTier(db, env);
  const limit = parseInt(env.FOUNDER_LIMIT || "200", 10);
  const sold = (await db.ref("meta/foundersSold").once("value")).val() || 0;
  return {
    tier, label: TIERS[tier].label, founderSpotsLeft: tier === "founder" ? Math.max(0, limit - sold) : 0,
    // For the iOS app: RevenueCat's public Apple key (appl_..., safe to share) and the App Store product.
    iosKey: env.REVENUECAT_IOS_KEY || null,
    iosProduct: env.IAP_PRODUCT_ID || "gamenightplus_lifetime",
  };
}

// POST /.netlify/functions/create-checkout  -> { url }
async function createCheckout(event, { stripe, auth, db, env }) {
  if (event.httpMethod !== "POST") throw new HttpError(405, "Use POST");
  const user = await requireUser(event, auth);
  const existing = await db.ref(`entitlements/${user.uid}/pro`).once("value");
  if (existing.val() === true) throw new HttpError(409, "You already have Game Night+.");

  const origin = siteOrigin(event, env);
  // With a test key, the live site would hand out Pro for the 4242 test card. Keep test
  // checkouts to previews until the live key is set (or ALLOW_TEST_CHECKOUT_ON_LIVE=true).
  const liveSite = env.SITE_URL || env.URL || DEFAULT_SITE;
  if (/^(sk|rk)_test_/.test(String(env.STRIPE_SECRET_KEY || "")) && origin === liveSite && env.ALLOW_TEST_CHECKOUT_ON_LIVE !== "true") {
    throw new HttpError(503, "Game Night+ purchases open very soon. Thanks for your patience!");
  }
  const tier = await currentTier(db, env);
  const t = TIERS[tier];
  // Secret (sk_) or restricted (rk_) key; restricted keys are what the Stripe dashboard now suggests.
  const isLive = /^(sk|rk)_live_/.test(String(env.STRIPE_SECRET_KEY || ""));
  const priceId = isLive ? env[t.priceEnv + "_LIVE"] : env[t.priceEnv];
  const managed = env.STRIPE_MANAGED_PAYMENTS === "true" || (env.STRIPE_MANAGED_PAYMENTS === "live" && isLive);
  const lineItem = priceId
    ? { price: priceId, quantity: 1 }
    : { quantity: 1, price_data: { currency: "usd", unit_amount: t.cents, product_data: { name: t.name, description: "One-time unlock. Game history, stats, squads, camera pip counting, all themes.", tax_code: env.STRIPE_TAX_CODE || "txcd_10103000" } } };

  const session = await stripe.checkout.sessions.create({
    mode: "payment",
    line_items: [lineItem],
    client_reference_id: user.uid,
    metadata: { uid: user.uid, app: APP_TAG, tier },
    payment_intent_data: { metadata: { uid: user.uid, app: APP_TAG, tier } },
    ...(user.email && user.email_verified ? { customer_email: user.email } : {}),
    customer_creation: "always",
    allow_promotion_codes: true,
    // Managed Payments: Stripe is merchant of record (sales tax, fraud, disputes, payment support).
    // Needs it switched on in the Stripe Dashboard and an eligible tax code on the product.
    ...(managed ? { managed_payments: { enabled: true } } : {}),
    success_url: `${origin}/play?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${origin}/play?checkout=cancel`,
  });
  return { url: session.url };
}

// POST /.netlify/functions/confirm-checkout {sessionId} -> { pro, email }
// Called when the buyer lands back on the app, so Pro turns on even without the webhook.
async function confirmCheckout(event, { stripe, auth, db }) {
  if (event.httpMethod !== "POST") throw new HttpError(405, "Use POST");
  const user = await requireUser(event, auth);
  const { sessionId } = parseBody(event);
  if (typeof sessionId !== "string" || !/^cs_[A-Za-z0-9_]+$/.test(sessionId)) throw new HttpError(400, "Bad session");
  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.client_reference_id !== user.uid) throw new HttpError(403, "This purchase belongs to another account");
  if (!isPaid(session)) return { pro: false, status: session.payment_status };
  const email = session.customer_details?.email || null;
  await grant(db, user.uid, { sessionId: session.id, email, tier: session.metadata?.tier });
  return { pro: true, email, tier: session.metadata?.tier || null };
}

// POST /.netlify/functions/stripe-webhook (Stripe calls this)
async function handleWebhook(event, { stripe, db, env }) {
  if (!env.STRIPE_WEBHOOK_SECRET) throw new HttpError(503, "Webhook not configured");
  const raw = event.isBase64Encoded ? Buffer.from(event.body || "", "base64") : Buffer.from(event.body || "", "utf8");
  let evt;
  try { evt = stripe.webhooks.constructEvent(raw, header(event, "stripe-signature"), env.STRIPE_WEBHOOK_SECRET); }
  catch { throw new HttpError(400, "Bad signature"); }

  const obj = evt.data.object;
  if ((evt.type === "checkout.session.completed" || evt.type === "checkout.session.async_payment_succeeded")
      && obj.metadata?.app === APP_TAG && obj.client_reference_id && isPaid(obj)) {
    await grant(db, obj.client_reference_id, { sessionId: obj.id, email: obj.customer_details?.email, tier: obj.metadata?.tier });
    return { received: true, granted: obj.client_reference_id };
  }
  if (evt.type === "charge.refunded" && obj.refunded === true && obj.payment_intent) {
    const piId = typeof obj.payment_intent === "string" ? obj.payment_intent : obj.payment_intent.id;
    const pi = await stripe.paymentIntents.retrieve(piId);
    if (pi.metadata?.app === APP_TAG && pi.metadata?.uid) {
      await db.ref(`entitlements/${pi.metadata.uid}`).update({ pro: false, refundedAt: Date.now() });
      return { received: true, revoked: pi.metadata.uid };
    }
  }
  return { received: true };
}

// POST /.netlify/functions/restore-purchase {prevIdToken?} -> { pro }
// For a user who signed in with email (on a new phone, or after switching accounts):
//  1. if they prove they owned a Pro account a moment ago (prevIdToken), move Pro over;
//  2. otherwise look up paid Stripe checkouts for their verified email.
async function restorePurchase(event, { stripe, auth, db }) {
  if (event.httpMethod !== "POST") throw new HttpError(405, "Use POST");
  const user = await requireUser(event, auth);
  const mine = await db.ref(`entitlements/${user.uid}/pro`).once("value");
  if (mine.val() === true) return { pro: true, via: "already" };

  const { prevIdToken } = parseBody(event);
  if (typeof prevIdToken === "string" && prevIdToken) {
    let prev = null;
    try { prev = await auth.verifyIdToken(prevIdToken); } catch { prev = null; }
    if (prev && prev.uid !== user.uid) {
      const prevEnt = await db.ref(`entitlements/${prev.uid}`).once("value");
      if (prevEnt.val()?.pro === true) {
        await grant(db, user.uid, { sessionId: prevEnt.val().sessionId, email: user.email || prevEnt.val().email, tier: prevEnt.val().tier, countSale: false });
        // One purchase, one account: the old (abandoned) account gives up Pro.
        await db.ref(`entitlements/${prev.uid}`).update({ pro: false, movedTo: user.uid });
        return { pro: true, via: "account" };
      }
    }
  }

  if (!user.email || !user.email_verified) return { pro: false };
  const list = await stripe.checkout.sessions.list({ customer_details: { email: user.email }, status: "complete", limit: 100 });
  const hit = (list.data || []).find((s) => s.metadata?.app === APP_TAG && isPaid(s));
  if (!hit) return { pro: false };
  await grant(db, user.uid, { sessionId: hit.id, email: user.email, tier: hit.metadata?.tier, countSale: false });
  return { pro: true, via: "email" };
}

// Firebase Admin (auth + database), created once per function instance.
let firebaseDeps = null;
function getFirebase(env = process.env) {
  if (firebaseDeps) return firebaseDeps;
  if (!env.FIREBASE_SERVICE_ACCOUNT) throw new HttpError(503, "Payments are not set up yet.");
  // firebase-admin v13+ has only the modular API (no admin.apps / admin.credential).
  const { initializeApp, getApps, cert } = require("firebase-admin/app");
  const { getAuth } = require("firebase-admin/auth");
  const { getDatabase } = require("firebase-admin/database");
  let sa = env.FIREBASE_SERVICE_ACCOUNT.trim();
  if (!sa.startsWith("{")) sa = Buffer.from(sa, "base64").toString("utf8");
  const creds = JSON.parse(sa);
  const app = getApps()[0] || initializeApp({
    credential: cert(creds),
    databaseURL: env.FIREBASE_DATABASE_URL || "https://mexican-train-24ffd-default-rtdb.firebaseio.com",
  });
  firebaseDeps = { auth: getAuth(app), db: getDatabase(app) };
  return firebaseDeps;
}

// Real dependencies, created once per function instance.
let realDeps = null;
function getDeps() {
  if (realDeps) return realDeps;
  const env = process.env;
  if (!env.STRIPE_SECRET_KEY || !env.FIREBASE_SERVICE_ACCOUNT) {
    throw new HttpError(503, "Payments are not set up yet.");
  }
  const Stripe = require("stripe");
  realDeps = { stripe: new Stripe(env.STRIPE_SECRET_KEY), ...getFirebase(env), env };
  return realDeps;
}

function makeHandler(fn) {
  return wrap((event) => fn(event, getDeps()));
}

module.exports = { createCheckout, confirmCheckout, handleWebhook, restorePurchase, getPrice, currentTier, grant, requireUser, parseBody, header, getFirebase, makeHandler, wrap, HttpError, APP_TAG };
