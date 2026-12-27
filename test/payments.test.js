// Run: npm test   (no network, no keys: Stripe and Firebase are faked; webhook signatures are real HMACs)
const test = require("node:test");
const assert = require("node:assert");
const Stripe = require("stripe");
const P = require("../netlify/lib/payments");

const WHSEC = "whsec_test_secret";
const realStripe = new Stripe("sk_test_fake");

function fakeDb(init = {}) {
  const data = JSON.parse(JSON.stringify(init));
  const get = (path) => path.split("/").reduce((o, k) => (o == null ? undefined : o[k]), data);
  return {
    data,
    ref(path) {
      return {
        async once() { const v = get(path); return { val: () => (v === undefined ? null : v) }; },
        async transaction(fn) {
          const keys = path.split("/"); let o = data;
          for (const k of keys.slice(0, -1)) { o[k] = o[k] || {}; o = o[k]; }
          o[keys[keys.length - 1]] = fn(o[keys[keys.length - 1]] ?? null);
        },
        async update(obj) {
          const keys = path.split("/"); let o = data;
          for (const k of keys) { o[k] = o[k] || {}; o = o[k]; }
          Object.assign(o, obj);
        },
      };
    },
  };
}
const fakeAuth = {
  async verifyIdToken(t) {
    const m = /^tok:([^:]+)(?::(.+))?$/.exec(t); if (!m) throw new Error("bad");
    return { uid: m[1], email: m[2] || undefined, email_verified: !!m[2] };
  },
};
function fakeStripe(sessions = {}, pis = {}) {
  const created = [];
  return {
    created,
    checkout: { sessions: {
      async create(p) { created.push(p); return { id: "cs_test_new", url: "https://checkout.stripe.com/c/pay/cs_test_new" }; },
      async retrieve(id) { if (!sessions[id]) throw new Error("no such session"); return sessions[id]; },
      async list(q) { return { data: Object.values(sessions).filter((s) => s.customer_details?.email === q.customer_details.email && s.status === q.status) }; },
    } },
    paymentIntents: { async retrieve(id) { return pis[id]; } },
    webhooks: realStripe.webhooks,
  };
}
const env = { URL: "https://mexicantrain.example", STRIPE_WEBHOOK_SECRET: WHSEC };
const post = (body, token, extra = {}) => ({ httpMethod: "POST", headers: { authorization: token ? `Bearer ${token}` : undefined, origin: "https://evil.example", ...extra }, body: body ? JSON.stringify(body) : "" });
const run = (fn, event, deps) => P.wrap((e) => fn(e, deps))(event).then((r) => ({ status: r.statusCode, body: JSON.parse(r.body) }));
const paid = (id, uid, email) => ({ id, status: "complete", payment_status: "paid", client_reference_id: uid, metadata: { app: P.APP_TAG, uid }, customer_details: { email } });

test("checkout: needs sign-in", async () => {
  const r = await run(P.createCheckout, post(null, null), { stripe: fakeStripe(), auth: fakeAuth, db: fakeDb(), env });
  assert.equal(r.status, 401);
});

test("checkout: default $4.99 inline price, uid attached, redirect only to our site", async () => {
  const stripe = fakeStripe();
  const r = await run(P.createCheckout, post(null, "tok:u1"), { stripe, auth: fakeAuth, db: fakeDb(), env });
  assert.equal(r.status, 200);
  assert.match(r.body.url, /^https:\/\/checkout\.stripe\.com\//);
  const p = stripe.created[0];
  assert.equal(p.mode, "payment");
  assert.equal(p.client_reference_id, "u1");
  assert.equal(p.line_items[0].price_data.unit_amount, 499);
  assert.ok(p.success_url.startsWith("https://mexicantrain.example/play?checkout=success&session_id={CHECKOUT_SESSION_ID}"));
  assert.equal(p.customer_email, undefined);
});

test("checkout: founder price ID wins, verified email prefilled", async () => {
  const stripe = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1:a@b.com", { origin: env.URL }), { stripe, auth: fakeAuth, db: fakeDb(), env: { ...env, STRIPE_PRICE_ID_FOUNDER: "price_f", STRIPE_PRICE_ID_STANDARD: "price_s" } });
  assert.deepEqual(stripe.created[0].line_items[0], { price: "price_f", quantity: 1 });
  assert.equal(stripe.created[0].metadata.tier, "founder");
  assert.equal(stripe.created[0].customer_email, "a@b.com");
});

test("checkout: refuses if already Pro", async () => {
  const r = await run(P.createCheckout, post(null, "tok:u1"), { stripe: fakeStripe(), auth: fakeAuth, db: fakeDb({ entitlements: { u1: { pro: true } } }), env });
  assert.equal(r.status, 409);
});

test("confirm: paid session grants Pro to its own uid only", async () => {
  const db = fakeDb();
  const stripe = fakeStripe({ cs_test_1: paid("cs_test_1", "u1", "a@b.com") });
  let r = await run(P.confirmCheckout, post({ sessionId: "cs_test_1" }, "tok:u2"), { stripe, auth: fakeAuth, db, env });
  assert.equal(r.status, 403);
  assert.equal(db.data.entitlements, undefined);
  r = await run(P.confirmCheckout, post({ sessionId: "cs_test_1" }, "tok:u1"), { stripe, auth: fakeAuth, db, env });
  assert.deepEqual(r.body, { pro: true, email: "a@b.com", tier: null });
  assert.equal(db.data.entitlements.u1.pro, true);
});

test("confirm: unpaid session does not grant", async () => {
  const db = fakeDb();
  const s = { ...paid("cs_test_2", "u1"), payment_status: "unpaid", status: "open" };
  const r = await run(P.confirmCheckout, post({ sessionId: "cs_test_2" }, "tok:u1"), { stripe: fakeStripe({ cs_test_2: s }), auth: fakeAuth, db, env });
  assert.equal(r.body.pro, false);
  assert.equal(db.data.entitlements, undefined);
});

function signed(evtObj) {
  const payload = JSON.stringify(evtObj);
  const sig = realStripe.webhooks.generateTestHeaderString({ payload, secret: WHSEC });
  return { httpMethod: "POST", headers: { "stripe-signature": sig }, body: payload };
}

test("webhook: rejects bad signature", async () => {
  const e = signed({ type: "checkout.session.completed", data: { object: paid("cs_x", "u9") } });
  e.headers["stripe-signature"] = "t=1,v1=deadbeef";
  const db = fakeDb();
  const r = await run(P.handleWebhook, e, { stripe: fakeStripe(), db, env });
  assert.equal(r.status, 400);
  assert.equal(db.data.entitlements, undefined);
});

test("webhook: checkout.session.completed grants Pro", async () => {
  const db = fakeDb();
  const r = await run(P.handleWebhook, signed({ id: "evt_1", type: "checkout.session.completed", data: { object: paid("cs_w", "u9", "z@z.com") } }), { stripe: fakeStripe(), db, env });
  assert.equal(r.status, 200);
  assert.equal(db.data.entitlements.u9.pro, true);
  assert.equal(db.data.entitlements.u9.email, "z@z.com");
});

test("webhook: ignores other apps' checkouts", async () => {
  const db = fakeDb();
  const s = paid("cs_o", "u9"); s.metadata.app = "other";
  await run(P.handleWebhook, signed({ type: "checkout.session.completed", data: { object: s } }), { stripe: fakeStripe(), db, env });
  assert.equal(db.data.entitlements, undefined);
});

test("webhook: full refund removes Pro", async () => {
  const db = fakeDb({ entitlements: { u9: { pro: true } } });
  const stripe = fakeStripe({}, { pi_1: { id: "pi_1", metadata: { app: P.APP_TAG, uid: "u9" } } });
  await run(P.handleWebhook, signed({ type: "charge.refunded", data: { object: { refunded: true, payment_intent: "pi_1" } } }), { stripe, db, env });
  assert.equal(db.data.entitlements.u9.pro, false);
});

test("restore: finds a paid checkout by verified email", async () => {
  const db = fakeDb();
  const stripe = fakeStripe({ cs_a: paid("cs_a", "oldphone", "a@b.com") });
  let r = await run(P.restorePurchase, post({}, "tok:newphone:a@b.com"), { stripe, auth: fakeAuth, db, env });
  assert.deepEqual(r.body, { pro: true, via: "email" });
  assert.equal(db.data.entitlements.newphone.pro, true);
  r = await run(P.restorePurchase, post({}, "tok:other:x@y.com"), { stripe, auth: fakeAuth, db, env });
  assert.equal(r.body.pro, false);
  r = await run(P.restorePurchase, post({}, "tok:anon"), { stripe, auth: fakeAuth, db, env });
  assert.equal(r.body.pro, false);
});

test("restore: moves Pro from the account you just left (proved by its token)", async () => {
  const db = fakeDb({ entitlements: { anonPro: { pro: true, sessionId: "cs_1" } } });
  const r = await run(P.restorePurchase, post({ prevIdToken: "tok:anonPro" }, "tok:emailUser:a@b.com"), { stripe: fakeStripe(), auth: fakeAuth, db, env });
  assert.deepEqual(r.body, { pro: true, via: "account" });
  assert.equal(db.data.entitlements.emailUser.pro, true);
  assert.equal(db.data.entitlements.anonPro.pro, false);
});

test("missing env: friendly 503", async () => {
  const saved = { ...process.env }; delete process.env.STRIPE_SECRET_KEY;
  const r = await P.makeHandler(P.createCheckout)(post(null, "tok:u1"));
  process.env = saved;
  assert.equal(r.statusCode, 503);
});

test("tiers: founder until 200 sold, then $7.99; FOUNDERS_OPEN=false ends it early", async () => {
  const e2 = { ...env, STRIPE_PRICE_ID_FOUNDER: "price_f", STRIPE_PRICE_ID_STANDARD: "price_s" };
  let r = await run(P.getPrice, { httpMethod: "GET" }, { db: fakeDb({ meta: { foundersSold: 199 } }), env: e2 });
  assert.deepEqual(r.body, { tier: "founder", label: "$4.99", founderSpotsLeft: 1, iosKey: null, iosProduct: "gamenightplus_lifetime" });
  r = await run(P.getPrice, { httpMethod: "GET" }, { db: fakeDb({ meta: { foundersSold: 200 } }), env: e2 });
  assert.deepEqual(r.body, { tier: "standard", label: "$7.99", founderSpotsLeft: 0, iosKey: null, iosProduct: "gamenightplus_lifetime" });
  r = await run(P.getPrice, { httpMethod: "GET" }, { db: fakeDb(), env: { ...e2, REVENUECAT_IOS_KEY: "appl_x", IAP_PRODUCT_ID: "gnp" } });
  assert.equal(r.body.iosKey, "appl_x"); assert.equal(r.body.iosProduct, "gnp");
  r = await run(P.getPrice, { httpMethod: "GET" }, { db: fakeDb(), env: { ...e2, FOUNDERS_OPEN: "false" } });
  assert.equal(r.body.tier, "standard");
  const stripe = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1"), { stripe, auth: fakeAuth, db: fakeDb({ meta: { foundersSold: 200 } }), env: e2 });
  assert.deepEqual(stripe.created[0].line_items[0], { price: "price_s", quantity: 1 });
  const stripe2 = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1"), { stripe: stripe2, auth: fakeAuth, db: fakeDb({ meta: { foundersSold: 200 } }), env });
  assert.equal(stripe2.created[0].line_items[0].price_data.unit_amount, 799);
});

test("founder sale counted once even if confirm and webhook both arrive; restores not counted", async () => {
  const db = fakeDb();
  const s = paid("cs_f", "u1", "a@b.com"); s.metadata.tier = "founder";
  const stripe = fakeStripe({ cs_f: s });
  await run(P.confirmCheckout, post({ sessionId: "cs_f" }, "tok:u1"), { stripe, auth: fakeAuth, db, env });
  await run(P.handleWebhook, signed({ type: "checkout.session.completed", data: { object: s } }), { stripe, db, env });
  assert.equal(db.data.meta.foundersSold, 1);
  assert.equal(db.data.entitlements.u1.founder, true);
  await run(P.restorePurchase, post({}, "tok:u2:a@b.com"), { stripe, auth: fakeAuth, db, env });
  assert.equal(db.data.entitlements.u2.pro, true);
  assert.equal(db.data.meta.foundersSold, 1);
});

test("checkout: returns to the deploy preview it came from, never to another site", async () => {
  const mk = async (origin) => { const stripe = fakeStripe(); await run(P.createCheckout, post(null, "tok:u1", { origin }), { stripe, auth: fakeAuth, db: fakeDb(), env: {} }); return stripe.created[0].success_url; };
  assert.ok((await mk("https://deploy-preview-5--mexican-train-scoreboard.netlify.app")).startsWith("https://deploy-preview-5--mexican-train-scoreboard.netlify.app/play?checkout=success"));
  assert.ok((await mk("https://mexican-train-scoreboard.netlify.app")).startsWith("https://mexican-train-scoreboard.netlify.app/play?"));
  assert.ok((await mk("https://evil--mexican-train-scoreboard.netlify.app.evil.com")).startsWith("https://mexican-train-scoreboard.netlify.app/play?"));
  assert.ok((await mk("https://mextrainscore.com")).startsWith("https://mextrainscore.com/play?"));
  assert.ok((await mk("https://www.mextrainscore.com")).startsWith("https://www.mextrainscore.com/play?"));
  assert.ok((await mk("https://mextrainscore.com.evil.com")).startsWith("https://mexican-train-scoreboard.netlify.app/play?"));
  assert.ok((await mk("https://x--other-site.netlify.app")).startsWith("https://mexican-train-scoreboard.netlify.app/play?"));
});

test("checkout: a test key never sells on the live site", async () => {
  const stripe = fakeStripe();
  const r = await run(P.createCheckout, post(null, "tok:u1", { origin: "https://mexican-train-scoreboard.netlify.app" }), { stripe, auth: fakeAuth, db: fakeDb(), env: { STRIPE_SECRET_KEY: "sk_test_x" } });
  assert.equal(r.status, 503);
  assert.equal(stripe.created.length, 0);
  const r2 = await run(P.createCheckout, post(null, "tok:u1", { origin: "https://deploy-preview-5--mexican-train-scoreboard.netlify.app" }), { stripe, auth: fakeAuth, db: fakeDb(), env: { STRIPE_SECRET_KEY: "sk_test_x" } });
  assert.equal(r2.status, 200);
});

test("checkout: Managed Payments only when switched on", async () => {
  let stripe = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1"), { stripe, auth: fakeAuth, db: fakeDb(), env });
  assert.equal(stripe.created[0].managed_payments, undefined);
  stripe = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1"), { stripe, auth: fakeAuth, db: fakeDb(), env: { ...env, STRIPE_MANAGED_PAYMENTS: "true" } });
  assert.deepEqual(stripe.created[0].managed_payments, { enabled: true });
});

test("checkout: live key uses live price IDs and 'live' Managed Payments; test key ignores both", async () => {
  const both = { STRIPE_PRICE_ID_FOUNDER: "price_test_f", STRIPE_PRICE_ID_FOUNDER_LIVE: "price_live_f", STRIPE_MANAGED_PAYMENTS: "live" };
  let stripe = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1"), { stripe, auth: fakeAuth, db: fakeDb(), env: { ...env, ...both, STRIPE_SECRET_KEY: "sk_live_x" } });
  assert.equal(stripe.created[0].line_items[0].price, "price_live_f");
  assert.deepEqual(stripe.created[0].managed_payments, { enabled: true });
  stripe = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1"), { stripe, auth: fakeAuth, db: fakeDb(), env: { ...env, ...both, STRIPE_SECRET_KEY: "sk_test_x", ALLOW_TEST_CHECKOUT_ON_LIVE: "true" } });
  assert.equal(stripe.created[0].line_items[0].price, "price_test_f");
  assert.equal(stripe.created[0].managed_payments, undefined);
  stripe = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1"), { stripe, auth: fakeAuth, db: fakeDb(), env: { ...env, STRIPE_PRICE_ID_FOUNDER: "price_test_f", STRIPE_SECRET_KEY: "sk_live_x" } });
  assert.equal(stripe.created[0].line_items[0].price_data.unit_amount, 499);
});

test("checkout: a restricted live key (rk_live_) counts as live", async () => {
  const stripe = fakeStripe();
  await run(P.createCheckout, post(null, "tok:u1"), { stripe, auth: fakeAuth, db: fakeDb(), env: { ...env, STRIPE_PRICE_ID_FOUNDER: "price_test_f", STRIPE_PRICE_ID_FOUNDER_LIVE: "price_live_f", STRIPE_MANAGED_PAYMENTS: "live", STRIPE_SECRET_KEY: "rk_live_x" } });
  assert.equal(stripe.created[0].line_items[0].price, "price_live_f");
  assert.deepEqual(stripe.created[0].managed_payments, { enabled: true });
});
