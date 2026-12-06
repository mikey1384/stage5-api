import { saveAnalyticsPreference } from "../src/lib/analytics-preferences.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { before, beforeEach } from "node:test";

import worker from "../src/index.ts";
import { ensureDatabase } from "../src/lib/db/core.ts";
import { registerDeviceApiToken } from "../src/lib/db/api-tokens.ts";
import { fulfillByoOpenAiUnlock } from "../src/lib/db/payments.ts";
import { getStripe } from "../src/lib/stripe.ts";
import { packQuantity, packs } from "../src/types/packs.ts";
import {
  createSqliteD1Database,
  resetSqliteD1Database,
} from "./helpers/sqlite-d1.mjs";

const { sqlite, db } = createSqliteD1Database();
const wranglerConfig = readFileSync(
  new URL("../wrangler.toml", import.meta.url),
  "utf8",
);
const workerEntrySource = readFileSync(
  new URL("../src/index.ts", import.meta.url),
  "utf8",
);

const env = {
  DB: db,
  ALLOWED_ORIGINS: "https://translator.tools",
  UI_ORIGIN: "https://translator.tools",
  STRIPE_SECRET_KEY: "sk_test_dummy",
  STRIPE_WEBHOOK_SECRET: "whsec_dummy",
  STRIPE_BYO_UNLOCK_PRICE_ID: "price_byo_unlock",
  RELAY_SECRET: "relay-secret",
  OPENAI_API_KEY: "openai-test-key",
  RECONCILE_CRON_ENABLED: "0",
  RECONCILE_CRON_DRY_RUN: "0",
};

const ctx = {
  waitUntil() {},
  passThroughOnException() {},
};

function authHeaders(apiToken, extra = {}) {
  return {
    Authorization: `Bearer ${apiToken}`,
    ...extra,
  };
}

async function apiRequest(path, init = {}) {
  const request = new Request(`http://localhost${path}`, init);
  return worker.fetch(request, env, ctx);
}

function count(sql, params = []) {
  const row = sqlite.prepare(sql).get(...params);
  return Number(row?.count ?? 0);
}

function configureStripeStubs({
  createSession,
  retrieveSession,
  listSessions,
  constructEvent,
} = {}) {
  const stripe = getStripe(env.STRIPE_SECRET_KEY);
  stripe.checkout.sessions.create =
    createSession ??
    (async () => ({
      id: "cs_test_default",
      url: "https://checkout.stripe.com/c/pay/cs_test_default",
    }));
  stripe.checkout.sessions.retrieve =
    retrieveSession ??
    (async (sessionId) => ({
      id: sessionId,
      status: "open",
      payment_status: "unpaid",
      mode: "payment",
      metadata: {},
      created: 1_700_000_000,
    }));
  stripe.checkout.sessions.list =
    listSessions ??
    (async () => ({
      data: [],
    }));
  stripe.webhooks.constructEventAsync =
    constructEvent ??
    (async () => {
      throw new Error("constructEventAsync stub not set for this test");
    });
}

async function withPaymentAlertEmailStub(run) {
  const originalFetch = globalThis.fetch;
  const originalEnv = {
    SENDGRID_API_KEY: env.SENDGRID_API_KEY,
    PAYMENT_ALERT_EMAIL_TO: env.PAYMENT_ALERT_EMAIL_TO,
    PAYMENT_ALERT_EMAIL_FROM: env.PAYMENT_ALERT_EMAIL_FROM,
  };
  const sent = [];

  env.SENDGRID_API_KEY = "sendgrid-test-key";
  env.PAYMENT_ALERT_EMAIL_TO = "mikey@stage5.tools";
  env.PAYMENT_ALERT_EMAIL_FROM = "alerts@stage5.tools";
  globalThis.fetch = async (url, init = {}) => {
    sent.push({
      url: String(url),
      body: JSON.parse(String(init.body || "{}")),
    });
    return new Response("", { status: 202 });
  };

  try {
    await run(sent);
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
}

before(async () => {
  resetSqliteD1Database(sqlite);
  await ensureDatabase({ DB: db });
});

beforeEach(() => {
  resetSqliteD1Database(sqlite);
  configureStripeStubs();
});

test("legacy payment streams return a polling fallback without invoking Durable Objects", async () => {
  let bindingTouched = false;
  env.PAYMENT_EVENTS = {
    idFromName() {
      bindingTouched = true;
      throw new Error("retired Durable Object binding was invoked");
    },
  };

  try {
    const response = await apiRequest(
      "/payments/events/11111111-1111-4111-8111-111111111111",
    );
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(await response.json(), {
      error: "Payment event stream unavailable",
      message: "Server push is not configured for this environment",
    });
    assert.equal(bindingTouched, false);
  } finally {
    delete env.PAYMENT_EVENTS;
  }
});

test("the retired payment event namespace cannot be instantiated again", () => {
  assert.doesNotMatch(wranglerConfig, /name\s*=\s*"PAYMENT_EVENTS"/);
  assert.match(
    wranglerConfig,
    /tag\s*=\s*"payment-events-v2"\s*deleted_classes\s*=\s*\["PaymentEventsDurableObject"\]/,
  );
  assert.doesNotMatch(workerEntrySource, /PaymentEventsDurableObject/);
});

test("credit pack fulfillment stays exact-once across mixed Stripe event types", async () => {
  const deviceId = "11111111-1111-4111-8111-111111111111";
  const paymentIntentId = "pi_test_credit";
  const sessionId = "cs_test_credit";
  const events = [
    {
      id: "evt_payment_intent_credit",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: paymentIntentId,
          status: "succeeded",
          metadata: {
            deviceId,
            packId: "MICRO",
          },
        },
      },
    },
    {
      id: "evt_checkout_credit",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          payment_status: "paid",
          payment_intent: paymentIntentId,
          metadata: {
            deviceId,
            packId: "MICRO",
          },
        },
      },
    },
  ];
  let eventIndex = 0;

  configureStripeStubs({
    constructEvent: async () => events[eventIndex++],
  });

  const first = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_test_credit_1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });
  const second = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_test_credit_2",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(
    sqlite
      .prepare("SELECT credit_balance FROM credits WHERE device_id = ?")
      .get(deviceId)?.credit_balance,
    packs.MICRO.credits,
  );
  assert.equal(
    count("SELECT COUNT(*) AS count FROM credit_ledger WHERE device_id = ?", [
      deviceId,
    ]),
    1,
  );
  assert.equal(
    count(
      "SELECT COUNT(*) AS count FROM stripe_fulfillments WHERE device_id = ? AND fulfillment_kind = 'credits'",
      [deviceId],
    ),
    1,
  );
  assert.equal(count("SELECT COUNT(*) AS count FROM processed_events"), 2);
});

test("retired pilot reservation no longer creates Stripe sessions", async () => {
  const response = await apiRequest("/payments/create-pilot-reservation", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Origin: "https://translator.tools",
    },
    body: JSON.stringify({ locale: "ja", source: "translate", website: "" }),
  });

  assert.equal(response.status, 410);
  const payload = await response.json();
  assert.equal(payload.translatorUrl, "https://translator.tools");
});

test("retired pilot reservation remains closed for every origin", async () => {
  const response = await apiRequest("/payments/create-pilot-reservation", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Origin: "https://example.com",
    },
    body: JSON.stringify({ locale: "en", source: "direct" }),
  });
  assert.equal(response.status, 410);
});

test("historical pilot checkout completion remains reconcilable after retirement", async () => {
  sqlite
    .prepare(
      `INSERT INTO stage5_pilot_reservations (
         checkout_session_id, reservation_id, experiment_tag, offer_code, status, source, locale
       ) VALUES (?, ?, ?, ?, 'created', ?, ?)`,
    )
    .run(
      "cs_test_default",
      "reservation_test_historical",
      "phantom_fund_experiment",
      "creator_localization_25",
      "pilot",
      "en",
    );

  configureStripeStubs({
    constructEvent: async () => ({
      id: "evt_test_pilot_completed",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_test_default",
          payment_status: "no_payment_required",
          payment_intent: null,
          metadata: {
            experimentTag: "phantom_fund_experiment",
            offerCode: "creator_localization_25",
          },
          customer_details: { email: "creator@example.com" },
          custom_fields: [
            {
              key: "video_url",
              type: "text",
              text: { value: "https://example.com/video" },
            },
            {
              key: "target_language",
              type: "text",
              text: { value: "Japanese" },
            },
            {
              key: "rights_confirmed",
              type: "dropdown",
              dropdown: { value: "confirmed" },
            },
          ],
        },
      },
    }),
  });

  const response = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_test_pilot",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });
  assert.equal(response.status, 200);

  const row = sqlite
    .prepare(
      `SELECT status, customer_email, video_url, target_language, rights_confirmed
       FROM stage5_pilot_reservations
       WHERE checkout_session_id = ?`,
    )
    .get("cs_test_default");
  assert.deepEqual(
    { ...row },
    {
      status: "completed",
      customer_email: "creator@example.com",
      video_url: "https://example.com/video",
      target_language: "Japanese",
      rights_confirmed: 1,
    },
  );
  assert.equal(count("SELECT COUNT(*) AS count FROM credit_ledger"), 0);
});

test("BYO unlock fulfillment stays exact-once across mixed Stripe event types", async () => {
  const deviceId = "22222222-2222-4222-8222-222222222222";
  const paymentIntentId = "pi_test_byo";
  const sessionId = "cs_test_byo";
  const events = [
    {
      id: "evt_payment_intent_byo",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: paymentIntentId,
          status: "succeeded",
          metadata: {
            deviceId,
            entitlement: "byo_openai",
          },
        },
      },
    },
    {
      id: "evt_checkout_byo",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          payment_status: "paid",
          payment_intent: paymentIntentId,
          metadata: {
            deviceId,
            entitlement: "byo_openai",
          },
        },
      },
    },
  ];
  let eventIndex = 0;

  configureStripeStubs({
    constructEvent: async () => events[eventIndex++],
  });

  const first = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_test_byo_1",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });
  const second = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_test_byo_2",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  const entitlementRow = sqlite
    .prepare(
      "SELECT byo_openai, byo_anthropic FROM entitlements WHERE device_id = ?",
    )
    .get(deviceId);
  assert.equal(entitlementRow?.byo_openai, 1);
  assert.equal(entitlementRow?.byo_anthropic, 1);
  assert.equal(
    count(
      "SELECT COUNT(*) AS count FROM stripe_fulfillments WHERE device_id = ? AND fulfillment_kind = 'entitlement'",
      [deviceId],
    ),
    1,
  );
});

test("fresh device with opaque token can create payment sessions and poll settlement without a credits row", async () => {
  const deviceId = "33333333-3333-4333-8333-333333333333";
  const apiToken = await registerDeviceApiToken({ deviceId });
  let createdCount = 0;
  const createdParams = [];

  configureStripeStubs({
    createSession: async (params) => {
      createdCount += 1;
      createdParams.push(params);
      return {
        id: createdCount === 1 ? "cs_test_pack" : "cs_test_byo_create",
        url: `https://checkout.stripe.com/c/pay/${createdCount}`,
        metadata: params.metadata,
      };
    },
    retrieveSession: async (sessionId) => ({
      id: sessionId,
      status: "open",
      payment_status: "unpaid",
      mode: "payment",
      metadata: {
        deviceId,
        packId: "MICRO",
      },
      created: 1_700_000_001,
    }),
  });

  const createPack = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "MICRO",
      locale: "en",
      placement: "free-preview-offer",
    }),
  });
  assert.equal(createPack.status, 200);
  const createPackJson = await createPack.json();
  assert.equal(createPackJson.sessionId, "cs_test_pack");
  assert.match(createPackJson.returnId, /^[a-zA-Z0-9_-]{16,128}$/);
  const packCheckoutRow = sqlite
    .prepare(
      `SELECT kind, status, pack_id, credits_delta, checkout_return_id, placement
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get("cs_test_pack");
  assert.deepEqual(
    { ...packCheckoutRow },
    {
      kind: "credits",
      status: "created",
      pack_id: "MICRO",
      credits_delta: packs.MICRO.credits,
      checkout_return_id: createPackJson.returnId,
      placement: "free-preview-offer",
    },
  );

  const packReturn = await apiRequest(
    `/payments/checkout-return/${encodeURIComponent(createPackJson.returnId)}`,
    {
      headers: authHeaders(apiToken),
    },
  );
  assert.equal(packReturn.status, 200);
  assert.deepEqual(await packReturn.json(), {
    sessionId: "cs_test_pack",
    mode: "credits",
    fulfillmentStatus: "created",
    packId: "MICRO",
    entitlement: null,
  });

  const createByo = await apiRequest("/payments/create-byo-unlock", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      locale: "en",
    }),
  });
  assert.equal(createByo.status, 200);
  const createByoJson = await createByo.json();
  assert.equal(createByoJson.sessionId, "cs_test_byo_create");
  assert.match(createByoJson.returnId, /^[a-zA-Z0-9_-]{16,128}$/);
  const byoCheckoutRow = sqlite
    .prepare(
      `SELECT kind, status, entitlement, checkout_return_id
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get("cs_test_byo_create");
  assert.deepEqual(
    { ...byoCheckoutRow },
    {
      kind: "entitlement",
      status: "created",
      entitlement: "byo_openai",
      checkout_return_id: createByoJson.returnId,
    },
  );
  assert.equal(createdParams[0]?.metadata?.deviceId, deviceId);
  assert.equal(createdParams[0]?.metadata?.packId, "MICRO");
  const packCancelUrl = new URL(createdParams[0]?.cancel_url);
  assert.equal(packCancelUrl.pathname, "/checkout/cancelled");
  assert.ok(packCancelUrl.searchParams.get("return_id"));
  assert.equal(packCancelUrl.searchParams.has("session_id"), false);
  assert.equal("payment_method_types" in createdParams[0], false);
  assert.deepEqual(createdParams[0]?.adaptive_pricing, { enabled: true });
  assert.equal(createdParams[0]?.line_items?.[0]?.price, packs.MICRO.priceId);
  assert.equal("price_data" in createdParams[0]?.line_items?.[0], false);
  assert.match(
    createdParams[1]?.success_url,
    /^https:\/\/translator\.tools\/checkout\/success\?mode=byo&return_id=[a-zA-Z0-9_-]+&session_id=\{CHECKOUT_SESSION_ID\}$/,
  );
  const byoCancelUrl = new URL(createdParams[1]?.cancel_url);
  assert.equal(byoCancelUrl.pathname, "/checkout/cancelled");
  assert.equal(byoCancelUrl.searchParams.get("mode"), "byo");
  assert.ok(byoCancelUrl.searchParams.get("return_id"));
  assert.equal(byoCancelUrl.searchParams.has("session_id"), false);
  assert.equal("payment_method_types" in createdParams[1], false);
  assert.deepEqual(createdParams[1]?.adaptive_pricing, { enabled: true });
  assert.equal(
    createdParams[1]?.line_items?.[0]?.price,
    env.STRIPE_BYO_UNLOCK_PRICE_ID,
  );
  assert.equal("price_data" in createdParams[1]?.line_items?.[0], false);

  const settlement = await apiRequest("/payments/session/cs_test_pack", {
    headers: authHeaders(apiToken),
  });
  assert.equal(settlement.status, 200);
  const settlementJson = await settlement.json();
  assert.equal(settlementJson.sessionId, "cs_test_pack");
  assert.equal(settlementJson.packId, "MICRO");
  assert.equal(
    count("SELECT COUNT(*) AS count FROM credits WHERE device_id = ?", [
      deviceId,
    ]),
    0,
  );
});

test("Korean UI locale alone turns adaptive pricing off (KRW would hit 원화결제차단)", async () => {
  const deviceId = "44444444-4444-4444-8444-444444444444";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const createdParams = [];

  configureStripeStubs({
    createSession: async (params) => {
      createdParams.push(params);
      return {
        id: "cs_test_korean_pack",
        url: "https://checkout.stripe.com/c/pay/cs_test_korean_pack",
        metadata: params.metadata,
      };
    },
  });

  const response = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "STANDARD",
      locale: "ko-KR",
      // An unknown placement (newer app) is dropped, never a refused sale.
      placement: "some-future-surface",
    }),
  });

  assert.equal(response.status, 200);
  assert.equal(createdParams[0]?.metadata?.placement, undefined);
  assert.equal((await response.json()).sessionId, "cs_test_korean_pack");
  assert.equal("payment_method_types" in createdParams[0], false);
  assert.deepEqual(createdParams[0]?.adaptive_pricing, { enabled: false });
  assert.equal(createdParams[0]?.locale, "ko");
  assert.equal(
    createdParams[0]?.line_items?.[0]?.price,
    packs.STANDARD.priceId,
  );
  assert.equal("price_data" in createdParams[0]?.line_items?.[0], false);
  assert.equal(createdParams[0]?.metadata?.packId, "STANDARD");
  assert.equal(createdParams[0]?.metadata?.deviceId, deviceId);
});

test("Korean UI locale from a non-KR request country still keeps USD (Stripe may geolocate KR)", async () => {
  const deviceId = "47474747-4747-4747-8747-474747474747";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const createdParams = [];

  configureStripeStubs({
    createSession: async (params) => {
      createdParams.push(params);
      return {
        id: "cs_test_korean_country_override",
        url: "https://checkout.stripe.com/c/pay/cs_test_korean_country_override",
        metadata: params.metadata,
      };
    },
  });

  const response = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
      "CF-IPCountry": "TH",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "MICRO",
      locale: "ko-KR",
      country: "TH",
    }),
  });

  assert.equal(response.status, 200);
  assert.equal(
    (await response.json()).sessionId,
    "cs_test_korean_country_override",
  );
  assert.equal("payment_method_types" in createdParams[0], false);
  assert.deepEqual(createdParams[0]?.adaptive_pricing, { enabled: false });
  assert.equal(createdParams[0]?.line_items?.[0]?.price, packs.MICRO.priceId);
  assert.equal("price_data" in createdParams[0]?.line_items?.[0], false);
});

test("Korean request country keeps USD price IDs with adaptive pricing off", async () => {
  const deviceId = "48484848-4848-4848-8848-484848484848";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const createdParams = [];

  configureStripeStubs({
    createSession: async (params) => {
      createdParams.push(params);
      return {
        id: "cs_test_korean_geo_override",
        url: "https://checkout.stripe.com/c/pay/cs_test_korean_geo_override",
        metadata: params.metadata,
      };
    },
  });

  const response = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
      "CF-IPCountry": "KR",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "MICRO",
      locale: "en-US",
      country: "US",
    }),
  });

  assert.equal(response.status, 200);
  assert.equal(
    (await response.json()).sessionId,
    "cs_test_korean_geo_override",
  );
  assert.equal("payment_method_types" in createdParams[0], false);
  assert.deepEqual(createdParams[0]?.adaptive_pricing, { enabled: false });
  assert.equal(createdParams[0]?.line_items?.[0]?.price, packs.MICRO.priceId);
  assert.equal("price_data" in createdParams[0]?.line_items?.[0], false);
});

test("BYO checkout uses USD price ID; Korean locale keeps adaptive pricing off", async () => {
  const deviceId = "49494949-4949-4949-8949-494949494949";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const createdParams = [];

  configureStripeStubs({
    createSession: async (params) => {
      createdParams.push(params);
      return {
        id: "cs_test_korean_byo",
        url: "https://checkout.stripe.com/c/pay/cs_test_korean_byo",
        metadata: params.metadata,
      };
    },
  });

  const response = await apiRequest("/payments/create-byo-unlock", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      locale: "ko-KR",
    }),
  });

  assert.equal(response.status, 200);
  assert.equal((await response.json()).sessionId, "cs_test_korean_byo");
  assert.equal("payment_method_types" in createdParams[0], false);
  assert.deepEqual(createdParams[0]?.adaptive_pricing, { enabled: false });
  assert.equal(createdParams[0]?.locale, "ko");
  assert.equal(
    createdParams[0]?.line_items?.[0]?.price,
    env.STRIPE_BYO_UNLOCK_PRICE_ID,
  );
  assert.equal("price_data" in createdParams[0]?.line_items?.[0], false);
  assert.equal(createdParams[0]?.metadata?.entitlement, "byo_openai");
  assert.equal(createdParams[0]?.metadata?.deviceId, deviceId);
});

test("checkout webhook writes authoritative fulfilled balance to checkout session", async () => {
  const deviceId = "bbbbbbbb-0000-4000-8000-000000000001";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_authoritative_balance";
  const paymentIntentId = "pi_test_authoritative_balance";

  configureStripeStubs({
    createSession: async (params) => ({
      id: sessionId,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      metadata: params.metadata,
    }),
    constructEvent: async () => ({
      id: "evt_authoritative_checkout",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          payment_status: "paid",
          payment_intent: paymentIntentId,
          metadata: {
            deviceId,
            packId: "STARTER",
          },
        },
      },
    }),
  });

  const createResponse = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "STARTER",
      locale: "en",
    }),
  });
  assert.equal(createResponse.status, 200);

  const webhookResponse = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_authoritative_checkout",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });
  assert.equal(webhookResponse.status, 200);

  const checkoutRow = sqlite
    .prepare(
      `SELECT status, payment_intent_id, stripe_event_id, stripe_event_type, credit_balance_after
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get(sessionId);
  assert.deepEqual(
    { ...checkoutRow },
    {
      status: "fulfilled",
      payment_intent_id: paymentIntentId,
      stripe_event_id: "evt_authoritative_checkout",
      stripe_event_type: "checkout.session.completed",
      credit_balance_after: packs.STARTER.credits,
    },
  );
});

test("payment intent success marks the resolved checkout session fulfilled", async () => {
  const deviceId = "bbbbbbbb-0000-4000-8000-000000000002";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_payment_intent_checkout_link";
  const paymentIntentId = "pi_test_payment_intent_checkout_link";

  configureStripeStubs({
    createSession: async (params) => ({
      id: sessionId,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      metadata: params.metadata,
    }),
    listSessions: async (params) => {
      assert.deepEqual(params, {
        payment_intent: paymentIntentId,
        limit: 1,
      });
      return {
        data: [
          {
            id: sessionId,
            status: "complete",
            payment_intent: paymentIntentId,
            metadata: {
              deviceId,
              packId: "STARTER",
            },
          },
        ],
      };
    },
    constructEvent: async () => ({
      id: "evt_payment_intent_checkout_link",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: paymentIntentId,
          status: "succeeded",
          metadata: {
            deviceId,
            packId: "STARTER",
          },
        },
      },
    }),
  });

  const createResponse = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "STARTER",
      locale: "en",
    }),
  });
  assert.equal(createResponse.status, 200);

  const webhookResponse = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_payment_intent_checkout_link",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });
  assert.equal(webhookResponse.status, 200);

  const checkoutRow = sqlite
    .prepare(
      `SELECT status, payment_intent_id, stripe_event_id, stripe_event_type, credit_balance_after
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get(sessionId);
  assert.deepEqual(
    { ...checkoutRow },
    {
      status: "fulfilled",
      payment_intent_id: paymentIntentId,
      stripe_event_id: "evt_payment_intent_checkout_link",
      stripe_event_type: "payment_intent.succeeded",
      credit_balance_after: packs.STARTER.credits,
    },
  );
});

test("late payment intent failures do not downgrade fulfilled checkout sessions", async () => {
  const deviceId = "bbbbbbbb-0000-4000-8000-000000000003";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_late_payment_failure_after_success";
  const successPaymentIntentId = "pi_late_failure_success";
  const failedPaymentIntentId = "pi_late_failure_old_attempt";
  let webhookCall = 0;

  configureStripeStubs({
    createSession: async (params) => ({
      id: sessionId,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      metadata: params.metadata,
    }),
    listSessions: async (params) => {
      assert.equal(params.limit, 1);
      assert.ok(
        params.payment_intent === successPaymentIntentId ||
          params.payment_intent === failedPaymentIntentId,
      );
      return {
        data: [
          {
            id: sessionId,
            status: "complete",
            payment_status: "paid",
            payment_intent: params.payment_intent,
            metadata: {
              deviceId,
              packId: "STARTER",
            },
          },
        ],
      };
    },
    constructEvent: async () => {
      const event =
        webhookCall === 0
          ? {
              id: "evt_late_failure_success",
              type: "payment_intent.succeeded",
              data: {
                object: {
                  id: successPaymentIntentId,
                  status: "succeeded",
                  metadata: {
                    deviceId,
                    packId: "STARTER",
                  },
                },
              },
            }
          : {
              id: "evt_late_failure_old_attempt",
              type: "payment_intent.payment_failed",
              data: {
                object: {
                  id: failedPaymentIntentId,
                  status: "requires_payment_method",
                  metadata: {
                    deviceId,
                    packId: "STARTER",
                  },
                  last_payment_error: {
                    message: "Your card was declined.",
                  },
                },
              },
            };
      webhookCall += 1;
      return event;
    },
  });

  const createResponse = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "STARTER",
      locale: "en",
    }),
  });
  assert.equal(createResponse.status, 200);

  const successWebhookResponse = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_late_failure_success",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });
  assert.equal(successWebhookResponse.status, 200);

  const failureWebhookResponse = await apiRequest("/stripe/webhook", {
    method: "POST",
    headers: {
      "stripe-signature": "sig_late_failure_old_attempt",
      "content-type": "application/json",
    },
    body: JSON.stringify({ ok: true }),
  });
  assert.equal(failureWebhookResponse.status, 200);

  const checkoutRow = sqlite
    .prepare(
      `SELECT status, payment_intent_id, stripe_event_id, stripe_event_type, credit_balance_after
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get(sessionId);
  assert.deepEqual(
    { ...checkoutRow },
    {
      status: "fulfilled",
      payment_intent_id: successPaymentIntentId,
      stripe_event_id: "evt_late_failure_success",
      stripe_event_type: "payment_intent.succeeded",
      credit_balance_after: packs.STARTER.credits,
    },
  );
});

test("malformed checkout creation JSON does not send payment alert email", async () => {
  await withPaymentAlertEmailStub(async (sent) => {
    for (const path of [
      "/payments/create-session",
      "/payments/create-byo-unlock",
    ]) {
      const response = await apiRequest(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: "{",
      });

      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, "Invalid JSON body");
    }

    assert.equal(sent.length, 0);
  });
});

test("client checkout failure events send payment alert email", async () => {
  const deviceId = "99999999-9999-4999-8999-999999999999";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_client_cancel";

  configureStripeStubs({
    createSession: async (params) => ({
      id: sessionId,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      metadata: params.metadata,
    }),
    retrieveSession: async (sessionId) => ({
      id: sessionId,
      status: "open",
      payment_status: "unpaid",
      mode: "payment",
      amount_total: 5000,
      currency: "usd",
      metadata: {
        deviceId,
        packId: "PRO",
      },
      payment_intent: "pi_checkout_client_event",
      created: 1_700_001_111,
    }),
  });

  const createResponse = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "PRO",
      locale: "en",
    }),
  });
  assert.equal(createResponse.status, 200);
  assert.equal((await createResponse.json()).sessionId, sessionId);

  await withPaymentAlertEmailStub(async (sent) => {
    const eventBody = {
      sessionId,
      eventType: "embedded_cancel_redirect",
      mode: "credits",
      packId: "PRO",
    };
    const headers = authHeaders(apiToken, {
      "content-type": "application/json",
      "X-Stage5-App-Version": "1.13.22",
    });
    const response = await apiRequest("/payments/checkout-event", {
      method: "POST",
      headers,
      body: JSON.stringify(eventBody),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    const replay = await apiRequest("/payments/checkout-event", {
      method: "POST",
      headers,
      body: JSON.stringify(eventBody),
    });

    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { ok: true, duplicate: true });
    assert.equal(sent.length, 1);
    assert.match(
      sent[0].body.personalizations[0].subject,
      /embedded_cancel_redirect/,
    );
    assert.match(sent[0].body.content[0].value, /cs_client_cancel/);
    assert.match(sent[0].body.content[0].value, /1\.13\.22/);
  });

  const checkoutRow = sqlite
    .prepare(
      `SELECT status, stripe_event_id, stripe_event_type, error_message
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get(sessionId);
  assert.deepEqual(
    { ...checkoutRow },
    {
      status: "cancelled",
      stripe_event_id:
        "checkout-client-event:cs_client_cancel:embedded_cancel_redirect",
      stripe_event_type: "checkout_client.embedded_cancel_redirect",
      error_message: "Translator reported embedded_cancel_redirect",
    },
  );

  const pollResponse = await apiRequest(`/payments/session/${sessionId}`, {
    method: "GET",
    headers: authHeaders(apiToken),
  });
  assert.equal(pollResponse.status, 200);
  assert.equal((await pollResponse.json()).fulfillmentStatus, "cancelled");
});

test("external_settlement_pending_timeout suppresses critical alert for abandoned unpaid open session without payment intent", async () => {
  const deviceId = "99999999-0000-4000-8000-000000000021";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_open_unpaid_timeout";

  configureStripeStubs({
    retrieveSession: async () => ({
      id: sessionId,
      status: "open",
      payment_status: "unpaid",
      payment_intent: null,
      mode: "payment",
      amount_total: 5000,
      currency: "usd",
      metadata: {
        deviceId,
        packId: "PRO",
      },
    }),
  });

  await withPaymentAlertEmailStub(async (sent) => {
    const response = await apiRequest("/payments/checkout-event", {
      method: "POST",
      headers: authHeaders(apiToken, {
        "content-type": "application/json",
        "X-Stage5-App-Version": "1.36.0",
      }),
      body: JSON.stringify({
        sessionId,
        eventType: "external_settlement_pending_timeout",
        mode: "credits",
        packId: "PRO",
      }),
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ok: true,
      suppressed: "unpaid_open_session",
    });
    assert.equal(sent.length, 0);
  });
});

test("external_settlement_pending_timeout still sends critical alert when payment was attempted or paid", async () => {
  const deviceId = "99999999-0000-4000-8000-000000000022";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const attemptedSessionId = "cs_attempted_timeout";
  const paidSessionId = "cs_paid_timeout";

  configureStripeStubs({
    retrieveSession: async (id) =>
      id === paidSessionId
        ? {
            id: paidSessionId,
            status: "complete",
            payment_status: "paid",
            payment_intent: "pi_paid_timeout",
            mode: "payment",
            amount_total: 5000,
            currency: "usd",
            metadata: { deviceId, packId: "PRO" },
          }
        : {
            id: attemptedSessionId,
            status: "open",
            payment_status: "unpaid",
            payment_intent: "pi_attempted_timeout",
            mode: "payment",
            amount_total: 5000,
            currency: "usd",
            metadata: { deviceId, packId: "PRO" },
          },
  });

  await withPaymentAlertEmailStub(async (sent) => {
    const attemptedRes = await apiRequest("/payments/checkout-event", {
      method: "POST",
      headers: authHeaders(apiToken, {
        "content-type": "application/json",
        "X-Stage5-App-Version": "1.36.0",
      }),
      body: JSON.stringify({
        sessionId: attemptedSessionId,
        eventType: "external_settlement_pending_timeout",
        mode: "credits",
        packId: "PRO",
      }),
    });
    assert.equal(attemptedRes.status, 200);
    assert.deepEqual(await attemptedRes.json(), { ok: true });

    const paidRes = await apiRequest("/payments/checkout-event", {
      method: "POST",
      headers: authHeaders(apiToken, {
        "content-type": "application/json",
        "X-Stage5-App-Version": "1.36.0",
      }),
      body: JSON.stringify({
        sessionId: paidSessionId,
        eventType: "external_settlement_pending_timeout",
        mode: "credits",
        packId: "PRO",
      }),
    });
    assert.equal(paidRes.status, 200);
    assert.deepEqual(await paidRes.json(), { ok: true });

    assert.equal(sent.length, 2);
    assert.match(sent[0].body.content[0].value, /Severity:\s*critical/i);
    assert.match(sent[0].body.content[0].value, /pi_attempted_timeout/);
    assert.match(sent[1].body.content[0].value, /Severity:\s*critical/i);
    assert.match(sent[1].body.content[0].value, /pi_paid_timeout/);
  });
});

test("Stripe payment failures send payment alert email", async () => {
  const deviceId = "aaaaaaaa-0000-4000-8000-000000000001";

  configureStripeStubs({
    constructEvent: async () => ({
      id: "evt_payment_failed_alert",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: "pi_payment_failed_alert",
          status: "requires_payment_method",
          amount: 5000,
          currency: "usd",
          metadata: {
            deviceId,
            packId: "PRO",
          },
          last_payment_error: {
            type: "card_error",
            code: "card_declined",
            decline_code: "authentication_required",
            message: "The card requires authentication.",
            payment_method: {
              type: "card",
            },
          },
        },
      },
    }),
  });

  await withPaymentAlertEmailStub(async (sent) => {
    const response = await apiRequest("/stripe/webhook", {
      method: "POST",
      headers: {
        "stripe-signature": "sig_payment_failed_alert",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });

    assert.equal(response.status, 200);
    assert.equal(sent.length, 1);
    assert.match(
      sent[0].body.personalizations[0].subject,
      /payment intent failed/,
    );
    assert.match(sent[0].body.content[0].value, /pi_payment_failed_alert/);
    assert.match(sent[0].body.content[0].value, /authentication_required/);
  });
});

test("Stripe payment failures persist a terminal state for checkout polling", async () => {
  const deviceId = "aaaaaaaa-0000-4000-8000-000000000002";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_payment_failed_broadcast";
  const paymentIntentId = "pi_payment_failed_broadcast";

  configureStripeStubs({
    createSession: async (params) => ({
      id: sessionId,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      metadata: params.metadata,
    }),
    retrieveSession: async () => ({
      id: sessionId,
      status: "expired",
      payment_status: "unpaid",
      mode: "payment",
      metadata: {
        deviceId,
        packId: "MICRO",
      },
      created: 1_700_000_000,
    }),
    listSessions: async (params) => {
      assert.deepEqual(params, {
        payment_intent: paymentIntentId,
        limit: 1,
      });
      return {
        data: [
          {
            id: sessionId,
            status: "expired",
            payment_intent: paymentIntentId,
            metadata: {
              deviceId,
              packId: "MICRO",
            },
          },
        ],
      };
    },
    constructEvent: async () => ({
      id: "evt_payment_failed_broadcast",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: paymentIntentId,
          status: "requires_payment_method",
          metadata: {
            deviceId,
            packId: "MICRO",
          },
          last_payment_error: {
            message: "Your card was declined.",
          },
        },
      },
    }),
  });

  const createResponse = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "MICRO",
      locale: "en",
    }),
  });
  assert.equal(createResponse.status, 200);

  await withPaymentAlertEmailStub(async () => {
    const response = await apiRequest("/stripe/webhook", {
      method: "POST",
      headers: {
        "stripe-signature": "sig_payment_failed_broadcast",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });
    assert.equal(response.status, 200);
  });

  const checkoutRow = sqlite
    .prepare(
      `SELECT status, payment_intent_id, stripe_event_id, stripe_event_type, error_message
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get(sessionId);
  assert.deepEqual(
    { ...checkoutRow },
    {
      status: "failed",
      payment_intent_id: paymentIntentId,
      stripe_event_id: "evt_payment_failed_broadcast",
      stripe_event_type: "payment_intent.payment_failed",
      error_message: "Your card was declined.",
    },
  );

  const pollResponse = await apiRequest(`/payments/session/${sessionId}`, {
    headers: authHeaders(apiToken),
  });
  assert.equal(pollResponse.status, 200);
  assert.equal((await pollResponse.json()).fulfillmentStatus, "failed");
});

test("Stripe payment failures keep open checkout sessions recoverable", async () => {
  const deviceId = "aaaaaaaa-0000-4000-8000-000000000003";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_payment_failed_open";
  const paymentIntentId = "pi_payment_failed_open";

  configureStripeStubs({
    createSession: async (params) => ({
      id: sessionId,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      metadata: params.metadata,
    }),
    listSessions: async (params) => {
      assert.deepEqual(params, {
        payment_intent: paymentIntentId,
        limit: 1,
      });
      return {
        data: [
          {
            id: sessionId,
            status: "open",
            payment_intent: paymentIntentId,
            metadata: {
              deviceId,
              packId: "MICRO",
            },
          },
        ],
      };
    },
    constructEvent: async () => ({
      id: "evt_payment_failed_open",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: paymentIntentId,
          status: "requires_payment_method",
          metadata: {
            deviceId,
            packId: "MICRO",
          },
          last_payment_error: {
            message: "Your card was declined.",
          },
        },
      },
    }),
  });

  const createResponse = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "MICRO",
      locale: "en",
    }),
  });
  assert.equal(createResponse.status, 200);

  await withPaymentAlertEmailStub(async (sent) => {
    const response = await apiRequest("/stripe/webhook", {
      method: "POST",
      headers: {
        "stripe-signature": "sig_payment_failed_open",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });
    assert.equal(response.status, 200);
    assert.equal(sent.length, 0);
  });

  const checkoutRow = sqlite
    .prepare(
      `SELECT status, payment_intent_id, stripe_event_id, stripe_event_type, error_message
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get(sessionId);
  assert.deepEqual(
    { ...checkoutRow },
    {
      status: "created",
      payment_intent_id: null,
      stripe_event_id: null,
      stripe_event_type: null,
      error_message: null,
    },
  );
});

test("Stripe payment failures with inconclusive session lookup do not cancel checkout", async () => {
  const deviceId = "aaaaaaaa-0000-4000-8000-000000000004";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_payment_failed_lookup_error";
  const paymentIntentId = "pi_payment_failed_lookup_error";

  configureStripeStubs({
    createSession: async (params) => ({
      id: sessionId,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      metadata: params.metadata,
    }),
    listSessions: async (params) => {
      assert.deepEqual(params, {
        payment_intent: paymentIntentId,
        limit: 1,
      });
      throw new Error("temporary Stripe lookup failure");
    },
    constructEvent: async () => ({
      id: "evt_payment_failed_lookup_error",
      type: "payment_intent.payment_failed",
      data: {
        object: {
          id: paymentIntentId,
          status: "requires_payment_method",
          metadata: {
            deviceId,
            packId: "MICRO",
          },
          last_payment_error: {
            message: "Your card was declined.",
          },
        },
      },
    }),
  });

  const createResponse = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId,
      packId: "MICRO",
      locale: "en",
    }),
  });
  assert.equal(createResponse.status, 200);

  await withPaymentAlertEmailStub(async (sent) => {
    const response = await apiRequest("/stripe/webhook", {
      method: "POST",
      headers: {
        "stripe-signature": "sig_payment_failed_lookup_error",
        "content-type": "application/json",
      },
      body: JSON.stringify({ ok: true }),
    });
    assert.equal(response.status, 200);
    assert.equal(sent.length, 1);
  });

  const checkoutRow = sqlite
    .prepare(
      `SELECT status, payment_intent_id, stripe_event_id, stripe_event_type, error_message
       FROM checkout_sessions
       WHERE checkout_session_id = ?`,
    )
    .get(sessionId);
  assert.deepEqual(
    { ...checkoutRow },
    {
      status: "created",
      payment_intent_id: null,
      stripe_event_id: null,
      stripe_event_type: null,
      error_message: null,
    },
  );
});

test("checkout creation is bound to the authenticated device", async () => {
  const apiToken = await registerDeviceApiToken({
    deviceId: "55555555-5555-4555-8555-555555555555",
  });

  const response = await apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, {
      "content-type": "application/json",
    }),
    body: JSON.stringify({
      deviceId: "66666666-6666-4666-8666-666666666666",
      packId: "MICRO",
      locale: "en",
    }),
  });

  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.error, "Forbidden");
});

test("checkout polling refuses sessions owned by another device", async () => {
  const deviceId = "77777777-7777-4777-8777-777777777777";
  const apiToken = await registerDeviceApiToken({ deviceId });

  configureStripeStubs({
    retrieveSession: async (sessionId) => ({
      id: sessionId,
      status: "complete",
      payment_status: "paid",
      mode: "payment",
      metadata: {
        deviceId: "88888888-8888-4888-8888-888888888888",
        packId: "MICRO",
      },
      created: 1_700_000_777,
    }),
  });

  const response = await apiRequest("/payments/session/cs_foreign_device", {
    headers: authHeaders(apiToken),
  });

  assert.equal(response.status, 403);
  const body = await response.json();
  assert.equal(body.error, "Forbidden");
});

for (const analyticsEnabled of [true, false]) test(`checkout fulfills once with analytics ${analyticsEnabled ? "on" : "off"}`, async () => {
  const deviceId = "99999999-0000-4000-8000-000000000010";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_measurement_exact_once";
  const paymentIntentId = "pi_measurement_exact_once";
  const originalFetch = globalThis.fetch;
  const originalAnalytics = {
    GA4_TRANSLATOR_MEASUREMENT_ID: env.GA4_TRANSLATOR_MEASUREMENT_ID,
    GA4_API_SECRET: env.GA4_API_SECRET,
    ANALYTICS_PSEUDONYM_SECRET: env.ANALYTICS_PSEUDONYM_SECRET,
  };
  const sentEvents = [];
  let webhookIndex = 0;

  env.GA4_TRANSLATOR_MEASUREMENT_ID = "G-PAYMENTTEST";
  env.GA4_API_SECRET = "payment-test-secret";
  env.ANALYTICS_PSEUDONYM_SECRET = "payment-pseudonym-secret";
  await saveAnalyticsPreference(env, `translator-device:${deviceId}`, { enabled: analyticsEnabled, revision: 1 });
  globalThis.fetch = async (_url, init) => {
    sentEvents.push(JSON.parse(String(init.body)).events[0]);
    return new Response(null, { status: 204 });
  };

  configureStripeStubs({
    createSession: async (params) => ({
      id: sessionId,
      url: `https://checkout.stripe.com/c/pay/${sessionId}`,
      metadata: params.metadata,
    }),
    listSessions: async () => ({
      data: [
        {
          id: sessionId,
          status: "complete",
          payment_status: "paid",
          payment_intent: paymentIntentId,
          metadata: { deviceId, packId: "STANDARD" },
        },
      ],
    }),
    constructEvent: async () => {
      const events = [
        {
          id: "evt_measurement_intent",
          type: "payment_intent.succeeded",
          data: {
            object: {
              id: paymentIntentId,
              status: "succeeded",
              amount_received: 1000,
              currency: "usd",
              metadata: { deviceId, packId: "STANDARD" },
            },
          },
        },
        {
          id: "evt_measurement_checkout",
          type: "checkout.session.completed",
          data: {
            object: {
              id: sessionId,
              payment_status: "paid",
              payment_intent: paymentIntentId,
              amount_total: 1000,
              currency: "usd",
              metadata: { deviceId, packId: "STANDARD" },
            },
          },
        },
      ];
      return events[webhookIndex++];
    },
  });

  try {
    const createResponse = await apiRequest("/payments/create-session", {
      method: "POST",
      headers: authHeaders(apiToken, { "content-type": "application/json" }),
      body: JSON.stringify({ deviceId, packId: "STANDARD", locale: "en" }),
    });
    assert.equal(createResponse.status, 200);

    for (const signature of ["sig_measurement_1", "sig_measurement_2"]) {
      const webhookResponse = await apiRequest("/stripe/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signature,
          "content-type": "application/json",
        },
        body: JSON.stringify({ ok: true }),
      });
      assert.equal(webhookResponse.status, 200);
    }

    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM stripe_fulfillments WHERE payment_intent_id = ?").get(paymentIntentId).n, 1);
    if (!analyticsEnabled) {
      assert.equal(count("SELECT COUNT(*) AS count FROM analytics_outbox"), 0);
      assert.equal(sentEvents.length, 0);
      assert.ok(sqlite.prepare("SELECT credit_balance FROM credits WHERE device_id = ?").get(deviceId).credit_balance > 0);
      return;
    }
    assert.equal(
      count(
        "SELECT COUNT(*) AS count FROM analytics_outbox WHERE event_name = 'begin_checkout'",
      ),
      1,
    );
    assert.equal(
      count(
        "SELECT COUNT(*) AS count FROM analytics_outbox WHERE event_name = 'purchase'",
      ),
      1,
    );
    const purchase = sqlite
      .prepare(
        "SELECT event_id, params_json FROM analytics_outbox WHERE event_name = 'purchase'",
      )
      .get();
    assert.equal(purchase.event_id, `purchase:${paymentIntentId}`);
    assert.deepEqual(JSON.parse(purchase.params_json), {
      transaction_id: paymentIntentId,
      affiliation: "Translator desktop",
      currency: "USD",
      value: 10,
      checkout_mode: "credits",
      commerce_surface: "translator_desktop",
      attribution_scope: "server_settlement",
      items: [
        {
          item_id: "credit_pack_standard",
          item_name: "Translator STANDARD credit pack",
          price: 10,
          quantity: 1,
          item_category: "credits",
        },
      ],
      engagement_time_msec: 1,
    });
    assert.equal(
      sentEvents.filter((event) => event.name === "purchase").length,
      1,
    );
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(originalAnalytics)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
});

test("fresh-device BYO unlock is readable through entitlements without a credits row", async () => {
  const deviceId = "44444444-4444-4444-8444-444444444444";
  const apiToken = await registerDeviceApiToken({ deviceId });

  const result = await fulfillByoOpenAiUnlock({
    deviceId,
    entitlement: "byo_openai",
    paymentIntentId: "pi_test_visible_byo",
    stripeEventType: "test.manual",
  });
  assert.equal(result, "applied");

  const response = await apiRequest(`/entitlements/${deviceId}`, {
    headers: authHeaders(apiToken),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body.entitlements, {
    byoOpenAi: true,
    byoAnthropic: true,
    byoElevenLabs: true,
    byoGemini: true,
  });
  assert.equal(
    count("SELECT COUNT(*) AS count FROM credits WHERE device_id = ?", [
      deviceId,
    ]),
    0,
  );
});

test("buildAdaptivePricing: any Korean signal keeps USD, others get local currency", async () => {
  const { buildAdaptivePricing } = await import("../src/routes/payments.ts");
  assert.deepEqual(buildAdaptivePricing({ requestCountry: "BR", locale: "pt-BR" }), { enabled: true });
  assert.deepEqual(buildAdaptivePricing({ requestCountry: "KR" }), { enabled: false });
  assert.deepEqual(buildAdaptivePricing({ requestCountry: "US", clientCountry: "kr" }), { enabled: false });
  assert.deepEqual(buildAdaptivePricing({ requestCountry: "JP", locale: "ko" }), { enabled: false });
  assert.deepEqual(buildAdaptivePricing({ requestCountry: "US", locale: "en", acceptLanguage: "ko-KR,ko;q=0.9,en;q=0.8" }), { enabled: false });
  assert.deepEqual(buildAdaptivePricing({ requestCountry: "US", locale: "en", acceptLanguage: "en-US,ko;q=0.5" }), { enabled: true });
  assert.deepEqual(buildAdaptivePricing({}), { enabled: true });
});

// ---- Several $1 packs in one payment (the free-preview offer's price) ----

function multiPackHelpers(deviceId) {
  return {
    balance: () =>
      sqlite
        .prepare("SELECT credit_balance FROM credits WHERE device_id = ?")
        .get(deviceId)?.credit_balance ?? 0,
    packRows: () =>
      sqlite
        .prepare(
          "SELECT delta, reason, json_extract(meta, '$.quantity') AS quantity FROM credit_ledger WHERE device_id = ? AND reason LIKE 'PACK_%'",
        )
        .all(deviceId)
        .map((row) => ({ ...row })),
  };
}

async function createMultiPackSession(apiToken, body) {
  return apiRequest("/payments/create-session", {
    method: "POST",
    headers: authHeaders(apiToken, { "content-type": "application/json" }),
    body: JSON.stringify(body),
  });
}

async function deliverWebhook(signature) {
  return apiRequest("/stripe/webhook", {
    method: "POST",
    headers: { "stripe-signature": signature, "content-type": "application/json" },
    body: JSON.stringify({ ok: true }),
  });
}

test("pack quantity is a whole number from 1 to 4 of the $1 pack, otherwise one", () => {
  assert.equal(packQuantity("MICRO", 3), 3);
  assert.equal(packQuantity("MICRO", "4"), 4);
  assert.equal(packQuantity("MICRO", undefined), 1);
  assert.equal(packQuantity("MICRO", null), 1);
  assert.equal(packQuantity("MICRO", 0), 1);
  assert.equal(packQuantity("MICRO", 5), 1);
  assert.equal(packQuantity("MICRO", 2.5), 1);
  assert.equal(packQuantity("MICRO", "2.5"), 1);
  assert.equal(packQuantity("MICRO", "-2"), 1);
  assert.equal(packQuantity("MICRO", "three"), 1);
  assert.equal(packQuantity("STARTER", 3), 1);
  assert.equal(packQuantity("PRO", "2"), 1);
});

test("three $1 packs in one checkout charge for three and grant three packs of credits", async () => {
  const deviceId = "cccccccc-0000-4000-8000-000000000001";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_multi_pack_checkout";
  const { balance, packRows } = multiPackHelpers(deviceId);
  let created;

  configureStripeStubs({
    createSession: async (params) => {
      created = params;
      return {
        id: sessionId,
        url: `https://checkout.stripe.com/c/pay/${sessionId}`,
        metadata: params.metadata,
      };
    },
    constructEvent: async () => ({
      id: "evt_multi_pack_checkout",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          payment_status: "paid",
          payment_intent: "pi_test_multi_pack_checkout",
          // Exactly what the server wrote on the session.
          metadata: created.metadata,
        },
      },
    }),
  });

  const response = await createMultiPackSession(apiToken, {
    deviceId,
    packId: "MICRO",
    quantity: 3,
    placement: "free-preview-offer",
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).quantity, 3);
  assert.deepEqual(created.line_items, [
    { price: packs.MICRO.priceId, quantity: 3 },
  ]);
  assert.equal(created.metadata.quantity, "3");
  assert.equal(created.metadata.credits, String(packs.MICRO.credits * 3));
  assert.equal(created.payment_intent_data.metadata.quantity, "3");
  assert.equal(
    sqlite
      .prepare("SELECT credits_delta FROM checkout_sessions WHERE checkout_session_id = ?")
      .get(sessionId).credits_delta,
    packs.MICRO.credits * 3,
  );

  assert.equal((await deliverWebhook("sig_multi_pack_checkout")).status, 200);
  assert.equal(balance(), packs.MICRO.credits * 3);
  assert.deepEqual(packRows(), [
    { delta: packs.MICRO.credits * 3, reason: "PACK_MICRO", quantity: 3 },
  ]);

  // The same event again grants nothing more.
  assert.equal((await deliverWebhook("sig_multi_pack_checkout")).status, 200);
  assert.equal(balance(), packs.MICRO.credits * 3);
  assert.equal(packRows().length, 1);

  // Nor does the payment-intent event for the same payment, even if its
  // own metadata named a different number.
  getStripe(env.STRIPE_SECRET_KEY).webhooks.constructEventAsync = async () => ({
    id: "evt_multi_pack_checkout_intent",
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_test_multi_pack_checkout",
        status: "succeeded",
        metadata: { deviceId, packId: "MICRO", quantity: "1" },
      },
    },
  });
  assert.equal((await deliverWebhook("sig_multi_pack_checkout_intent")).status, 200);
  assert.equal(balance(), packs.MICRO.credits * 3);
  assert.equal(packRows().length, 1);
});

test("a payment-intent confirmation of a multi-pack checkout grants the same credits", async () => {
  const deviceId = "cccccccc-0000-4000-8000-000000000002";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_multi_pack_intent";
  const paymentIntentId = "pi_test_multi_pack_intent";
  const { balance, packRows } = multiPackHelpers(deviceId);
  let created;

  configureStripeStubs({
    createSession: async (params) => {
      created = params;
      return {
        id: sessionId,
        url: `https://checkout.stripe.com/c/pay/${sessionId}`,
        metadata: params.metadata,
      };
    },
    // The session cannot be found, so only the payment intent's own
    // metadata says how many packs were bought.
    listSessions: async () => ({ data: [] }),
    constructEvent: async () => ({
      id: "evt_multi_pack_intent",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: paymentIntentId,
          status: "succeeded",
          metadata: created.payment_intent_data.metadata,
        },
      },
    }),
  });

  assert.equal(
    (
      await createMultiPackSession(apiToken, {
        deviceId,
        packId: "MICRO",
        quantity: 4,
      })
    ).status,
    200,
  );
  assert.equal((await deliverWebhook("sig_multi_pack_intent")).status, 200);
  assert.equal(balance(), packs.MICRO.credits * 4);
  assert.deepEqual(packRows(), [
    { delta: packs.MICRO.credits * 4, reason: "PACK_MICRO", quantity: 4 },
  ]);
});

test("a checkout without a quantity still buys exactly one pack", async () => {
  const deviceId = "cccccccc-0000-4000-8000-000000000003";
  const apiToken = await registerDeviceApiToken({ deviceId });
  const sessionId = "cs_test_single_pack_default";
  const { balance, packRows } = multiPackHelpers(deviceId);
  let created;

  configureStripeStubs({
    createSession: async (params) => {
      created = params;
      return {
        id: sessionId,
        url: `https://checkout.stripe.com/c/pay/${sessionId}`,
        metadata: params.metadata,
      };
    },
    constructEvent: async () => ({
      id: "evt_single_pack_default",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          payment_status: "paid",
          payment_intent: "pi_test_single_pack_default",
          metadata: created.metadata,
        },
      },
    }),
  });

  assert.equal(
    (await createMultiPackSession(apiToken, { deviceId, packId: "MICRO" })).status,
    200,
  );
  assert.deepEqual(created.line_items, [
    { price: packs.MICRO.priceId, quantity: 1 },
  ]);
  assert.equal("quantity" in created.metadata, false);
  assert.equal((await deliverWebhook("sig_single_pack_default")).status, 200);
  assert.equal(balance(), packs.MICRO.credits);
  assert.deepEqual(packRows(), [
    { delta: packs.MICRO.credits, reason: "PACK_MICRO", quantity: null },
  ]);
});

test("quantities the offer never uses are refused before Stripe is called", async () => {
  const deviceId = "cccccccc-0000-4000-8000-000000000004";
  const apiToken = await registerDeviceApiToken({ deviceId });
  let stripeCalls = 0;
  configureStripeStubs({
    createSession: async () => {
      stripeCalls += 1;
      return { id: "cs_never", url: "https://checkout.stripe.com/c/pay/cs_never" };
    },
  });
  for (const body of [
    { deviceId, packId: "MICRO", quantity: 5 },
    { deviceId, packId: "MICRO", quantity: 0 },
    { deviceId, packId: "MICRO", quantity: 1.5 },
    { deviceId, packId: "MICRO", quantity: "3" },
    { deviceId, packId: "STARTER", quantity: 2 },
    { deviceId, packId: "PRO", quantity: 4 },
  ]) {
    const response = await createMultiPackSession(apiToken, body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal(stripeCalls, 0);
});
