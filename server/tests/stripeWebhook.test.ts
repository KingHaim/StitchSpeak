import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import Stripe from 'stripe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { stripePriceIdForPack } from '../src/services/stripeCatalog';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitchspeak-stripe-webhook-'));
process.env.DATA_DIR = dataDir;
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_only_not_live';
process.env.STRIPE_SECRET_KEY = 'rk_test_placeholder';

const PRICE = stripePriceIdForPack('credits_7') ?? '';
const stripe = new Stripe('rk_test_placeholder', { apiVersion: '2026-11-18.endive' });

let webhookRouter: typeof import('../src/routes/stripeWebhook').default;
let creditStore: typeof import('../src/services/creditStore');
let eventSeq = 0;

beforeAll(async () => {
  webhookRouter = (await import('../src/routes/stripeWebhook')).default;
  creditStore = await import('../src/services/creditStore');
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function listen(app: express.Express): Promise<{ server: import('node:http').Server; base: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No address');
      resolve({ server, base: `http://127.0.0.1:${address.port}` });
    });
  });
}

function sessionPayload(params: {
  paymentIntent: string;
  sub?: string;
  omitSub?: boolean;
  app?: string;
  paymentStatus?: string;
  sessionStatus?: string;
  currency?: string;
  subtotal?: number;
  total?: number;
  discount?: number;
  managed?: boolean;
  priceId?: string;
  type?: string;
}) {
  eventSeq += 1;
  const metadata: Record<string, string> = {
    app: params.app ?? 'stitchspeak',
    packId: 'credits_7',
    credits: '7',
    priceId: params.priceId ?? PRICE,
  };
  if (!params.omitSub) metadata.sub = params.sub ?? 'buyer';
  return {
    id: `evt_${eventSeq}`,
    object: 'event',
    type: params.type ?? 'checkout.session.completed',
    data: {
      object: {
        id: `cs_${params.paymentIntent}`,
        object: 'checkout.session',
        payment_status: params.paymentStatus ?? 'paid',
        status: params.sessionStatus ?? 'complete',
        currency: params.currency ?? 'eur',
        amount_subtotal: params.subtotal ?? 700,
        amount_total: params.total ?? 700,
        total_details: { amount_discount: params.discount ?? 0 },
        customer_details: { email: 'buyer@example.com' },
        payment_intent: params.paymentIntent,
        managed_payments: { enabled: params.managed !== false },
        metadata,
      },
    },
  };
}

async function postWebhook(base: string, payload: unknown, options: { sign?: boolean } = {}) {
  const body = JSON.stringify(payload);
  const signature = options.sign === false
    ? 't=1,v1=bad'
    : await stripe.webhooks.generateTestHeaderStringAsync({
      payload: body,
      secret: process.env.STRIPE_WEBHOOK_SECRET ?? '',
    });
  return fetch(`${base}/api/stripe/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Stripe-Signature': signature },
    body,
  });
}

async function withWebhook<T>(run: (base: string) => Promise<T>): Promise<T> {
  const app = express();
  app.use('/api/stripe/webhook', webhookRouter);
  const { server, base } = await listen(app);
  try {
    return await run(base);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
}

describe('stripe managed payments webhook', () => {
  it('grants credits for a paid Managed Payments session', async () => {
    await withWebhook(async (base) => {
      const response = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_paid',
        sub: 'buyer-paid',
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ applied: true });
      expect(creditStore.getBalance('buyer-paid')).toBe(7);
      expect(creditStore.hasPaymentOrder('pi_paid')).toBe(true);
    });
  });

  it('grants when Adaptive Pricing changes the currency and tax is included in the price', async () => {
    await withWebhook(async (base) => {
      const response = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_adaptive',
        sub: 'buyer-adaptive',
        currency: 'usd',
        subtotal: 579,
        total: 800,
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ applied: true });
      expect(creditStore.getBalance('buyer-adaptive')).toBe(7);
    });
  });

  it('credits a partial discount and a 100% promotion', async () => {
    await withWebhook(async (base) => {
      const partial = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_partial',
        sub: 'buyer-partial',
        subtotal: 700,
        discount: 210,
        total: 490,
      }));
      expect(partial.status).toBe(200);
      expect(await partial.json()).toMatchObject({ applied: true });

      const free = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_free',
        sub: 'buyer-free',
        subtotal: 700,
        discount: 700,
        total: 0,
        paymentStatus: 'no_payment_required',
      }));
      expect(free.status).toBe(200);
      expect(await free.json()).toMatchObject({ applied: true });
      expect(creditStore.getBalance('buyer-partial')).toBe(7);
      expect(creditStore.getBalance('buyer-free')).toBe(7);
    });
  });

  it('acks an unpaid session and grants only after the later paid event', async () => {
    await withWebhook(async (base) => {
      const pending = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_pending',
        sub: 'buyer-pending',
        paymentStatus: 'unpaid',
      }));
      expect(pending.status).toBe(200);
      expect(await pending.json()).toMatchObject({ applied: false, reason: 'pending_or_unpaid' });
      expect(creditStore.getBalance('buyer-pending')).toBe(0);
      expect(creditStore.getUnappliedOrder('pi_pending')?.status).toBe('unpaid');

      const paid = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_pending',
        sub: 'buyer-pending',
        type: 'checkout.session.async_payment_succeeded',
      }));
      expect(paid.status).toBe(200);
      expect(await paid.json()).toMatchObject({ applied: true });
      expect(creditStore.getBalance('buyer-pending')).toBe(7);
      expect(creditStore.getUnappliedOrder('pi_pending')).toBeNull();
    });
  });

  it('does not grant a session that is not Managed Payments or uses another price', async () => {
    await withWebhook(async (base) => {
      const plain = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_plain',
        sub: 'buyer-plain',
        managed: false,
      }));
      expect(plain.status).toBe(200);
      expect(await plain.json()).toMatchObject({ applied: false, reason: 'not_managed_payments' });
      expect(creditStore.getBalance('buyer-plain')).toBe(0);

      const wrong = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_wrong_price',
        sub: 'buyer-wrong-price',
        priceId: 'price_other_product',
      }));
      expect(wrong.status).toBe(200);
      expect(await wrong.json()).toMatchObject({ applied: false, reason: 'wrong_price' });
      expect(creditStore.hasPaymentOrder('pi_wrong_price')).toBe(false);
    });
  });

  it('ignores sessions and refunds that belong to another product on the account', async () => {
    await withWebhook(async (base) => {
      const other = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_aura',
        sub: 'buyer-aura',
        app: 'aura',
      }));
      expect(other.status).toBe(200);
      expect(await other.json()).toMatchObject({ ignored: true });
      expect(creditStore.getUnappliedOrder('pi_aura')).toBeNull();
      expect(creditStore.getBalance('buyer-aura')).toBe(0);

      eventSeq += 1;
      const refund = await postWebhook(base, {
        id: `evt_${eventSeq}`,
        object: 'event',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_aura',
            object: 'charge',
            amount_refunded: 700,
            payment_intent: 'pi_aura_refund',
            metadata: { app: 'aura' },
          },
        },
      });
      expect(refund.status).toBe(200);
      expect(await refund.json()).toMatchObject({ ignored: true });
    });
  });

  it('saves an underpayment, a missing account, and a deleted account without granting', async () => {
    creditStore.addCredits('buyer-deleted', 1);
    creditStore.deleteCreditAccount('buyer-deleted');
    await withWebhook(async (base) => {
      const under = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_under',
        sub: 'buyer-under',
        subtotal: 700,
        total: 100,
      }));
      expect(under.status).toBe(200);
      expect(await under.json()).toMatchObject({ applied: false, reason: 'underpaid' });
      expect(creditStore.getUnappliedOrder('pi_under')?.reason).toBe('underpaid');

      const missing = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_missing_sub',
        omitSub: true,
      }));
      expect(missing.status).toBe(200);
      expect(await missing.json()).toMatchObject({ applied: false, reason: 'missing_sub' });

      const deleted = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_deleted',
        sub: 'buyer-deleted',
      }));
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toMatchObject({ applied: false, reason: 'deleted_account' });
      expect(creditStore.getBalance('buyer-deleted')).toBe(0);
    });
  });

  it('records an async payment failure without granting', async () => {
    await withWebhook(async (base) => {
      const response = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_failed',
        sub: 'buyer-failed',
        type: 'checkout.session.async_payment_failed',
        paymentStatus: 'unpaid',
      }));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ applied: false, reason: 'async_payment_failed' });
      expect(creditStore.getBalance('buyer-failed')).toBe(0);
      expect(creditStore.getUnappliedOrder('pi_failed')?.status).toBe('failed');
    });
  });

  it('grants once when the paid event is delivered twice', async () => {
    await withWebhook(async (base) => {
      const payload = sessionPayload({ paymentIntent: 'pi_dup', sub: 'buyer-dup' });
      const [first, second] = await Promise.all([
        postWebhook(base, payload),
        postWebhook(base, payload),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(creditStore.getBalance('buyer-dup')).toBe(7);
    });
  });

  it('rejects an invalid signature', async () => {
    await withWebhook(async (base) => {
      const before = creditStore.paymentReconciliationHealth();
      const response = await postWebhook(
        base,
        sessionPayload({ paymentIntent: 'pi_bad_sig', sub: 'buyer-bad-sig' }),
        { sign: false },
      );
      expect(response.status).toBe(400);
      expect(creditStore.getBalance('buyer-bad-sig')).toBe(0);
      expect(creditStore.paymentReconciliationHealth().unresolvedAnomalies).toBeGreaterThan(
        before.unresolvedAnomalies,
      );
    });
  });

  it('asks Stripe to retry a StitchSpeak refund until the purchase exists, then revokes', async () => {
    await withWebhook(async (base) => {
      eventSeq += 1;
      const early = await postWebhook(base, {
        id: `evt_${eventSeq}`,
        object: 'event',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_early',
            object: 'charge',
            amount_refunded: 700,
            payment_intent: 'pi_refund',
            metadata: { app: 'stitchspeak' },
          },
        },
      });
      expect(early.status).toBe(409);

      const paid = await postWebhook(base, sessionPayload({
        paymentIntent: 'pi_refund',
        sub: 'buyer-refund',
      }));
      expect(paid.status).toBe(200);
      expect(creditStore.getBalance('buyer-refund')).toBe(7);

      eventSeq += 1;
      const refund = await postWebhook(base, {
        id: `evt_${eventSeq}`,
        object: 'event',
        type: 'charge.refunded',
        data: {
          object: {
            id: 'ch_refund',
            object: 'charge',
            amount_refunded: 700,
            payment_intent: 'pi_refund',
            metadata: { app: 'stitchspeak' },
          },
        },
      });
      expect(refund.status).toBe(200);
      expect(await refund.json()).toMatchObject({ applied: true });
      expect(creditStore.getBalance('buyer-refund')).toBe(0);
    });
  });
});
