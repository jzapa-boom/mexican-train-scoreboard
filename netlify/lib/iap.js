// Game Night+ bought in the iOS app (Apple in-app purchase through RevenueCat)
// -> the same entitlements/{uid}.pro that Stripe web purchases use.
//
// The app tells RevenueCat to use the Firebase uid as its "app user ID", so after a
// purchase or "Restore purchases" the server asks RevenueCat (never the phone) whether
// that uid owns the Game Night+ entitlement, and records it in Firebase.
//
// Env vars (Netlify):
//   REVENUECAT_SECRET_KEY     required  RevenueCat > Project settings > API keys > Secret API key (sk_...)
//   REVENUECAT_ENTITLEMENT    optional  entitlement identifier in RevenueCat (default "pro")
//   REVENUECAT_WEBHOOK_AUTH   optional  any long random string; paste the same value into the
//                                       RevenueCat webhook's "Authorization header value". Turns on
//                                       the webhook, which removes Pro when Apple refunds a purchase.
//   FIREBASE_SERVICE_ACCOUNT  required  (same as for Stripe)

const { grant, currentTier, requireUser, parseBody, header, HttpError } = require("./payments");

const RC_API = "https://api.revenuecat.com/v1";
// Firebase uids are short alphanumeric strings; anything else is never used as a database key.
const UID_RE = /^[A-Za-z0-9_-]{1,128}$/;

// Ask RevenueCat whether this app user owns the entitlement.
async function rcEntitlement(uid, { fetch, env }) {
  const res = await fetch(`${RC_API}/subscribers/${encodeURIComponent(uid)}`, {
    headers: { Authorization: `Bearer ${env.REVENUECAT_SECRET_KEY}`, "Content-Type": "application/json" },
  });
  if (!res.ok) throw Object.assign(new Error(`RevenueCat ${res.status}`), { code: `rc_${res.status}` });
  const data = await res.json();
  const ent = data?.subscriber?.entitlements?.[env.REVENUECAT_ENTITLEMENT || "pro"];
  // A one-time (lifetime) purchase has no expiry date.
  const active = !!ent && (ent.expires_date == null || Date.parse(ent.expires_date) > Date.now());
  if (!active) return { active: false };
  const product = ent.product_identifier || null;
  const tx = (data.subscriber.non_subscriptions?.[product] || []).slice(-1)[0] || {};
  return { active: true, product, transactionId: tx.store_transaction_id || tx.id || null, sandbox: !!tx.is_sandbox };
}

// POST /.netlify/functions/confirm-iap -> { pro }
// The iOS app calls this right after a purchase or a restore.
async function confirmIap(event, { auth, db, env, fetch }) {
  if (event.httpMethod !== "POST") throw new HttpError(405, "Use POST");
  if (!env.REVENUECAT_SECRET_KEY) throw new HttpError(503, "In-app purchases are not set up yet.");
  const user = await requireUser(event, auth);
  parseBody(event);
  const current = (await db.ref(`entitlements/${user.uid}`).once("value")).val();
  if (current?.pro === true) return { pro: true, via: "already" };
  const rc = await rcEntitlement(user.uid, { fetch, env });
  if (!rc.active) return { pro: false };
  const tier = await currentTier(db, env);
  await grant(db, user.uid, { source: "apple", tier, transactionId: rc.transactionId, email: user.email || null });
  return { pro: true, tier };
}

// POST /.netlify/functions/revenuecat-webhook (RevenueCat calls this)
// Re-checks each user the event names and keeps Firebase in step: grants Pro if RevenueCat
// says they own it, removes Apple-granted Pro after a refund. Stripe-granted Pro is never touched.
async function handleRcWebhook(event, { db, env, fetch }) {
  if (!env.REVENUECAT_WEBHOOK_AUTH || !env.REVENUECAT_SECRET_KEY) throw new HttpError(503, "Webhook not configured");
  const got = String(header(event, "authorization") || "").replace(/^Bearer /, "");
  if (got !== env.REVENUECAT_WEBHOOK_AUTH) throw new HttpError(401, "Bad authorization");
  const evt = parseBody(event).event || {};
  const ids = [evt.app_user_id, evt.original_app_user_id, ...(evt.transferred_to || []), ...(evt.transferred_from || [])]
    .filter((id) => typeof id === "string" && !id.startsWith("$RCAnonymousID") && UID_RE.test(id));
  const result = { received: true, granted: [], revoked: [] };
  for (const uid of [...new Set(ids)]) {
    const current = (await db.ref(`entitlements/${uid}`).once("value")).val();
    const rc = await rcEntitlement(uid, { fetch, env });
    if (rc.active && current?.pro !== true) {
      await grant(db, uid, { source: "apple", tier: await currentTier(db, env), transactionId: rc.transactionId });
      result.granted.push(uid);
    } else if (!rc.active && current?.pro === true && current.source === "apple") {
      await db.ref(`entitlements/${uid}`).update({ pro: false, refundedAt: Date.now() });
      result.revoked.push(uid);
    }
  }
  return result;
}

function makeIapHandler(fn) {
  const { wrap, getFirebase } = require("./payments");
  return wrap((event) => fn(event, { ...getFirebase(process.env), env: process.env, fetch: globalThis.fetch }));
}

module.exports = { confirmIap, handleRcWebhook, rcEntitlement, makeIapHandler };
