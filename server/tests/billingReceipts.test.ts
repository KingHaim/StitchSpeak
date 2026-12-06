import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import type Stripe from 'stripe';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

let setStripePaymentsForTests: typeof import('../src/services/stripeCheckout').setStripePaymentsForTests;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitchspeak-billing-receipts-test-'));
process.env.DATA_DIR = dataDir;

const receiptUrl = 'https://pay.stripe.com/receipts/acct_test/rcpt_test';
let server: import('node:http').Server;
let base: string;
let ownerSession: string;
let remoteOrderRequests = 0;

beforeAll(async () => {
  const [{ default: creditsRouter }, creditStore, sessions, checkout] = await Promise.all([
    import('../src/routes/credits'),
    import('../src/services/creditStore'),
    import('../src/services/sessionStore'),
    import('../src/services/stripeCheckout'),
  ]);
  setStripePaymentsForTests = checkout.setStripePaymentsForTests;

  creditStore.recordPurchaseAndGrantCredits({
    eventId: 'billing:owner',
    orderId: 'pi_receipt_owned',
    sub: 'billing-owner',
    credits: 20,
    amountPaidCents: 2_000,
  });
  creditStore.recordPurchaseAndGrantCredits({
    eventId: 'billing:other',
    orderId: 'pi_receipt_other',
    sub: 'billing-other',
    credits: 7,
    amountPaidCents: 700,
  });
  ownerSession = sessions.createSession({
    sub: 'billing-owner',
    email: 'owner@example.com',
    identityProvider: 'email',
    emailVerified: true,
  });

  const app = express();
  app.use('/api/credits', creditsRouter);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No address');
      base = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
});

beforeEach(() => {
  remoteOrderRequests = 0;
  setStripePaymentsForTests({
    createCheckoutSession: async () => {
      throw new Error('checkout should not run');
    },
    listCheckoutSessions: async () => {
      throw new Error('list should not run');
    },
    retrievePaymentIntent: async (id) => {
      remoteOrderRequests += 1;
      return {
        id,
        latest_charge: { receipt_url: receiptUrl },
      } as Stripe.PaymentIntent;
    },
  });
});

afterAll(async () => {
  setStripePaymentsForTests(null);
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('billing receipts', () => {
  it('lists only purchases owned by the signed-in user', async () => {
    const response = await fetch(`${base}/api/credits/orders`, {
      headers: { Cookie: `ss_session=${ownerSession}` },
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      orders: Array<{ orderId: string; creditsGranted: number; amountPaidCents: number }>;
    };
    expect(body.orders).toEqual([
      expect.objectContaining({
        orderId: 'pi_receipt_owned',
        creditsGranted: 20,
        amountPaidCents: 2_000,
      }),
    ]);
  });

  it('redirects an owned purchase to its Stripe receipt', async () => {
    const response = await fetch(
      `${base}/api/credits/orders/pi_receipt_owned/receipt`,
      {
        headers: { Cookie: `ss_session=${ownerSession}` },
        redirect: 'manual',
      },
    );

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(receiptUrl);
    expect(remoteOrderRequests).toBe(1);
  });

  it('does not request or reveal another user’s receipt', async () => {
    const response = await fetch(
      `${base}/api/credits/orders/pi_receipt_other/receipt`,
      {
        headers: { Cookie: `ss_session=${ownerSession}` },
        redirect: 'manual',
      },
    );

    expect(response.status).toBe(404);
    expect(remoteOrderRequests).toBe(0);
  });
});
