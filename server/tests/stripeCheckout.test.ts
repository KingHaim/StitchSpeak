import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type Stripe from 'stripe';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitchspeak-stripe-checkout-'));
process.env.DATA_DIR = dataDir;

let createStripeCheckout: typeof import('../src/services/stripeCheckout').createStripeCheckout;
let isStripeConfigured: typeof import('../src/services/stripeCheckout').isStripeConfigured;
let isStripeWebhookConfigured: typeof import('../src/services/stripeCheckout').isStripeWebhookConfigured;
let missingStripeConfig: typeof import('../src/services/stripeCheckout').missingStripeConfig;
let setStripePaymentsForTests: typeof import('../src/services/stripeCheckout').setStripePaymentsForTests;
let getCreditPack: typeof import('../src/services/pricing').getCreditPack;
let stripePriceIdForPack: typeof import('../src/services/stripeCatalog').stripePriceIdForPack;

beforeAll(async () => {
  const checkout = await import('../src/services/stripeCheckout');
  const pricing = await import('../src/services/pricing');
  const catalog = await import('../src/services/stripeCatalog');
  createStripeCheckout = checkout.createStripeCheckout;
  isStripeConfigured = checkout.isStripeConfigured;
  isStripeWebhookConfigured = checkout.isStripeWebhookConfigured;
  missingStripeConfig = checkout.missingStripeConfig;
  setStripePaymentsForTests = checkout.setStripePaymentsForTests;
  getCreditPack = pricing.getCreditPack;
  stripePriceIdForPack = catalog.stripePriceIdForPack;
});

afterAll(() => {
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const ORIGINAL = {
  secretKey: process.env.STRIPE_SECRET_KEY,
  webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
};

afterEach(() => {
  setStripePaymentsForTests(null);
  if (ORIGINAL.secretKey === undefined) delete process.env.STRIPE_SECRET_KEY;
  else process.env.STRIPE_SECRET_KEY = ORIGINAL.secretKey;
  if (ORIGINAL.webhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
  else process.env.STRIPE_WEBHOOK_SECRET = ORIGINAL.webhookSecret;
});

describe('Stripe Managed Payments checkout', () => {
  it('stays disabled until both the key and the webhook secret exist', () => {
    process.env.STRIPE_SECRET_KEY = 'rk_test_placeholder';
    delete process.env.STRIPE_WEBHOOK_SECRET;
    expect(isStripeWebhookConfigured()).toBe(false);
    expect(isStripeConfigured()).toBe(false);
    expect(missingStripeConfig()).toContain('STRIPE_WEBHOOK_SECRET');
  });

  it('opens a Managed Payments session for the pack price and nothing else', async () => {
    process.env.STRIPE_SECRET_KEY = 'rk_test_placeholder';
    process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test_only';
    expect(isStripeConfigured()).toBe(true);

    let captured: Stripe.Checkout.SessionCreateParams | undefined;
    setStripePaymentsForTests({
      createCheckoutSession: async (params) => {
        captured = params;
        return { url: 'https://checkout.stripe.com/c/pay/cs_test_managed' } as Stripe.Checkout.Session;
      },
      listCheckoutSessions: async () => {
        throw new Error('list should not run');
      },
      retrievePaymentIntent: async () => {
        throw new Error('retrieve should not run');
      },
    });

    const pack = getCreditPack('credits_7');
    if (!pack) throw new Error('missing pack');
    const url = await createStripeCheckout({
      pack,
      userSub: 'buyer-1',
      userEmail: 'buyer@example.com',
      origin: 'https://stitchspeak.com',
    });

    expect(url).toBe('https://checkout.stripe.com/c/pay/cs_test_managed');
    expect(captured?.mode).toBe('payment');
    expect(captured?.managed_payments).toEqual({ enabled: true });
    expect(captured?.allow_promotion_codes).toBe(true);
    expect(captured?.line_items).toEqual([{ price: stripePriceIdForPack('credits_7'), quantity: 1 }]);
    expect(captured?.success_url).toBe('https://stitchspeak.com/?checkout=success');
    expect(captured?.metadata).toMatchObject({
      app: 'stitchspeak',
      packId: 'credits_7',
      credits: '7',
      sub: 'buyer-1',
    });
    expect(captured?.payment_intent_data?.metadata).toMatchObject({ app: 'stitchspeak', packId: 'credits_7' });
    expect(captured?.integration_identifier).toMatch(/^stitchspeak_credits_[a-z]{8}$/);
    for (const key of [
      'payment_method_types',
      'automatic_tax',
      'adaptive_pricing',
      'tax_id_collection',
      'shipping_address_collection',
      'invoice_creation',
    ]) {
      expect(captured).not.toHaveProperty(key);
    }
    expect(captured?.payment_intent_data).not.toHaveProperty('statement_descriptor');
    expect(captured?.payment_intent_data).not.toHaveProperty('receipt_email');
    expect(captured?.payment_intent_data).not.toHaveProperty('application_fee_amount');
    expect(captured?.payment_intent_data).not.toHaveProperty('on_behalf_of');
    expect(captured?.payment_intent_data).not.toHaveProperty('transfer_data');
  });
});
