import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type Stripe from 'stripe';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

let setStripePaymentsForTests: typeof import('../src/services/stripeCheckout').setStripePaymentsForTests;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitchspeak-admin-payments-'));
process.env.DATA_DIR = dataDir;
process.env.ADMIN_EMAILS = 'owner@example.com';
process.env.STRIPE_SECRET_KEY = 'rk_test_placeholder';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_only';

let remoteOrderLists = 0;
let server: import('node:http').Server;
let base: string;
let adminCookie: string;
let store: typeof import('../src/services/creditStore');

beforeAll(async () => {
  const [{ default: adminRouter }, creditStore, sessions, checkout] = await Promise.all([
    import('../src/routes/admin'),
    import('../src/services/creditStore'),
    import('../src/services/sessionStore'),
    import('../src/services/stripeCheckout'),
  ]);
  setStripePaymentsForTests = checkout.setStripePaymentsForTests;
  store = creditStore;

  store.saveUnappliedOrder({
    orderId: 'pi_missing',
    reason: 'missing_sub',
    status: 'paid',
    payload: {
      id: 'cs_missing',
      paymentStatus: 'paid',
      sessionStatus: 'complete',
      currency: 'eur',
      amountSubtotal: 700,
      amountTotal: 700,
      amountDiscount: 0,
      customerEmail: 'buyer@example.com',
      paymentIntentId: 'pi_missing',
      managedPayments: true,
      metadata: {
        app: 'stitchspeak',
        sub: 'buyer-1',
        packId: 'credits_7',
        credits: '7',
        priceId: 'price_test_7',
      },
    },
    sub: 'buyer-1',
    packId: 'credits_7',
    credits: 7,
  });
  store.saveUnappliedOrder({
    orderId: 'ls_legacy',
    reason: 'missing_sub',
    status: 'paid',
    payload: {
      meta: { custom_data: { sub: 'buyer-1', packId: 'credits_7', credits: '7' } },
      data: { id: 'ls_legacy' },
    },
    sub: 'buyer-1',
    packId: 'credits_7',
    credits: 7,
  });

  const token = sessions.createSession({
    sub: 'admin-1',
    email: 'owner@example.com',
    identityProvider: 'google',
    emailVerified: true,
  });
  adminCookie = `ss_session=${token}`;

  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No address');
      base = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

afterAll(async () => {
  setStripePaymentsForTests(null);
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  remoteOrderLists = 0;
  const now = Math.floor(Date.now() / 1000);
  setStripePaymentsForTests({
    createCheckoutSession: async () => {
      throw new Error('checkout should not run');
    },
    retrievePaymentIntent: async () => {
      throw new Error('receipt should not run');
    },
    listCheckoutSessions: async () => {
      remoteOrderLists += 1;
      return {
        object: 'list',
        url: '/v1/checkout/sessions',
        has_more: false,
        data: [
          {
            id: 'cs_missing',
            object: 'checkout.session',
            metadata: { app: 'stitchspeak' },
            payment_status: 'paid',
            payment_intent: 'pi_missing',
            amount_total: 700,
            customer_details: { email: 'buyer@example.com' },
            created: now,
          },
          {
            id: 'cs_already',
            object: 'checkout.session',
            metadata: { app: 'stitchspeak' },
            payment_status: 'paid',
            payment_intent: 'pi_already',
            amount_total: 700,
            created: now,
          },
          {
            id: 'cs_aura',
            object: 'checkout.session',
            metadata: { app: 'aura' },
            payment_status: 'paid',
            payment_intent: 'pi_aura',
            amount_total: 900,
            created: now,
          },
        ],
      } as unknown as Stripe.ApiList<Stripe.Checkout.Session>;
    },
  });
});

afterEach(() => {
  setStripePaymentsForTests(null);
});

function adminHeaders(extra: RequestInit = {}) {
  return {
    ...extra,
    headers: {
      Origin: 'http://localhost:5173',
      Cookie: adminCookie,
      'Content-Type': 'application/json',
      ...(extra.headers ?? {}),
    },
  };
}

describe('admin payment reconcile', () => {
  it('lists paid StitchSpeak checkouts that were not credited', async () => {
    store.recordPurchaseAndGrantCredits({
      eventId: 'stripe_paid:pi_already',
      orderId: 'pi_already',
      sub: 'paid-user',
      credits: 7,
      amountPaidCents: 700,
    });

    const response = await fetch(`${base}/api/admin/payments/reconcile`, adminHeaders());
    expect(response.status).toBe(200);
    expect(remoteOrderLists).toBe(1);
    const body = await response.json() as {
      missingCredits: Array<{ orderId: string; source: string }>;
      unapplied: Array<{ orderId: string; payloadJson?: string }>;
      stripeError?: string;
    };
    expect(body.stripeError).toBeUndefined();
    expect(body.missingCredits.map((row) => row.orderId)).toEqual(['pi_missing', 'ls_legacy']);
    expect(body.missingCredits.find((row) => row.orderId === 'pi_missing')?.source).toBe('stripe');
    expect(body.unapplied.some((row) => row.orderId === 'pi_missing')).toBe(true);
    expect(body.unapplied[0]?.payloadJson).toBeUndefined();
  });

  it('applies a stored Stripe session and refuses a leftover Lemon Squeezy payload', async () => {
    const legacy = await fetch(`${base}/api/admin/payments/unapplied/ls_legacy/apply`, adminHeaders({
      method: 'POST',
      body: '{}',
    }));
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toMatchObject({ applied: false, reason: 'not_stripe' });
    expect(store.getBalance('buyer-1')).toBe(0);

    const response = await fetch(`${base}/api/admin/payments/unapplied/pi_missing/apply`, adminHeaders({
      method: 'POST',
      body: '{}',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ applied: true });
    expect(store.getBalance('buyer-1')).toBe(7);
    expect(store.hasPaymentOrder('pi_missing')).toBe(true);

    const again = await fetch(`${base}/api/admin/payments/unapplied/pi_missing/apply`, adminHeaders({
      method: 'POST',
      body: '{}',
    }));
    expect(again.status).toBe(200);
    expect(await again.json()).toMatchObject({ applied: false, reason: 'already_credited' });
    expect(store.getBalance('buyer-1')).toBe(7);
  });

  it('dismisses an unapplied order for health recovery', async () => {
    store.saveUnappliedOrder({
      orderId: 'admin-dismiss',
      reason: 'underpaid',
      status: 'paid',
      payload: {},
    });
    const response = await fetch(`${base}/api/admin/payments/unapplied/admin-dismiss/dismiss`, adminHeaders({
      method: 'POST',
      body: '{}',
    }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ dismissed: true });
    expect(store.isPaymentOrderDismissed('admin-dismiss')).toBe(true);
  });

  it('rejects a non-admin caller', async () => {
    const response = await fetch(`${base}/api/admin/payments/reconcile`);
    expect(response.status).toBe(401);
  });
});
