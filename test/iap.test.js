// Run: npm test   (no network: RevenueCat and Firebase are faked)
const test = require("node:test");
const assert = require("node:assert");
const P = require("../netlify/lib/payments");
const I = require("../netlify/lib/iap");

function fakeDb(init = {}) {
  const data = JSON.parse(JSON.stringify(init));
  const get = (path) => path.split("/").reduce((o, k) => (o == null ? undefined : o[k]), data);
  const walk = (path) => { let o = data; const keys = path.split("/"); for (const k of keys.slice(0, -1)) { o[k] = o[k] || {}; o = o[k]; } return [o, keys[keys.length - 1]]; };
  return {
    data,
    ref(path) {
      return {
        async once() { const v = get(path); return { val: () => (v === undefined ? null : v) }; },
        async transaction(fn) { const [o, k] = walk(path); o[k] = fn(o[k] ?? null); },
        async update(obj) { const [o, k] = walk(path); o[k] = Object.assign(o[k] || {}, obj); },
      };
    },
  };
}
const fakeAuth = { async verifyIdToken(t) { const m = /^tok:(.+)$/.exec(t); if (!m) throw new Error("bad"); return { uid: m[1] }; } };
// RevenueCat: owners = { uid: true } -> lifetime "pro" entitlement
function fakeRc(owners) {
  const calls = [];
  const fetch = async (url, opts) => {
    calls.push({ url, auth: opts.headers.Authorization });
    const uid = decodeURIComponent(url.split("/subscribers/")[1]);
    const own = owners[uid];
    return { ok: true, status: 200, async json() {
      return { subscriber: {
        entitlements: own ? { pro: { expires_date: null, product_identifier: "gnp_lifetime" } } : {},
        non_subscriptions: own ? { gnp_lifetime: [{ id: "rc1", store_transaction_id: "2000000123", is_sandbox: false }] } : {},
      } };
    } };
  };
  fetch.calls = calls;
  return fetch;
}
const env = { REVENUECAT_SECRET_KEY: "sk_rc", REVENUECAT_WEBHOOK_AUTH: "hook-secret" };
const post = (body, auth) => ({ httpMethod: "POST", headers: { authorization: auth }, body: body ? JSON.stringify(body) : "" });
const run = (fn, event, deps) => P.wrap((e) => fn(e, deps))(event).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body) }));

test("confirm-iap: needs sign-in", async () => {
  const r = await run(I.confirmIap, post(null, null), { auth: fakeAuth, db: fakeDb(), env, fetch: fakeRc({}) });
  assert.equal(r.status, 401);
});

test("confirm-iap: grants Pro only when RevenueCat says this uid owns it", async () => {
  const db = fakeDb();
  const fetch = fakeRc({ u1: true });
  let r = await run(I.confirmIap, post(null, "Bearer tok:u2"), { auth: fakeAuth, db, env, fetch });
  assert.deepEqual(r.body, { pro: false });
  assert.equal(db.data.entitlements, undefined);
  r = await run(I.confirmIap, post(null, "Bearer tok:u1"), { auth: fakeAuth, db, env, fetch });
  assert.equal(r.body.pro, true);
  assert.equal(db.data.entitlements.u1.pro, true);
  assert.equal(db.data.entitlements.u1.source, "apple");
  assert.equal(db.data.entitlements.u1.transactionId, "2000000123");
  assert.equal(db.data.meta.foundersSold, 1);
  assert.equal(fetch.calls[1].auth, "Bearer sk_rc");
});

test("confirm-iap: already Pro (e.g. bought on the web) -> no RevenueCat call, nothing changes", async () => {
  const db = fakeDb({ entitlements: { u1: { pro: true, source: "stripe" } } });
  const fetch = fakeRc({});
  const r = await run(I.confirmIap, post(null, "Bearer tok:u1"), { auth: fakeAuth, db, env, fetch });
  assert.deepEqual(r.body, { pro: true, via: "already" });
  assert.equal(fetch.calls.length, 0);
});

test("confirm-iap: friendly 503 without the RevenueCat key", async () => {
  const r = await run(I.confirmIap, post(null, "Bearer tok:u1"), { auth: fakeAuth, db: fakeDb(), env: {}, fetch: fakeRc({}) });
  assert.equal(r.status, 503);
});

test("rc webhook: rejects a wrong Authorization header", async () => {
  const r = await run(I.handleRcWebhook, post({ event: { app_user_id: "u1" } }, "nope"), { db: fakeDb(), env, fetch: fakeRc({ u1: true }) });
  assert.equal(r.status, 401);
});

test("rc webhook: grants a purchase, removes Apple Pro after a refund, never touches Stripe Pro", async () => {
  const db = fakeDb({ entitlements: { refunded: { pro: true, source: "apple" }, web: { pro: true, source: "stripe" } } });
  const fetch = fakeRc({ buyer: true });
  let r = await run(I.handleRcWebhook, post({ event: { type: "NON_RENEWING_PURCHASE", app_user_id: "buyer" } }, "hook-secret"), { db, env, fetch });
  assert.deepEqual(r.body.granted, ["buyer"]);
  r = await run(I.handleRcWebhook, post({ event: { type: "CANCELLATION", app_user_id: "refunded" } }, "Bearer hook-secret"), { db, env, fetch });
  assert.deepEqual(r.body.revoked, ["refunded"]);
  assert.equal(db.data.entitlements.refunded.pro, false);
  r = await run(I.handleRcWebhook, post({ event: { type: "CANCELLATION", app_user_id: "web" } }, "hook-secret"), { db, env, fetch });
  assert.deepEqual(r.body.revoked, []);
  assert.equal(db.data.entitlements.web.pro, true);
});

test("rc webhook: transfer moves Pro to the new uid; anonymous and odd ids ignored", async () => {
  const db = fakeDb({ entitlements: { old: { pro: true, source: "apple" } } });
  const fetch = fakeRc({ newer: true });
  const r = await run(I.handleRcWebhook, post({ event: { type: "TRANSFER", transferred_from: ["old", "$RCAnonymousID:abc"], transferred_to: ["newer", "a/b"] } }, "hook-secret"), { db, env, fetch });
  assert.deepEqual(r.body.granted, ["newer"]);
  assert.deepEqual(r.body.revoked, ["old"]);
  assert.equal(fetch.calls.length, 2);
});
