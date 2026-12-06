import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

let setStripePaymentsForTests: typeof import('../src/services/stripeCheckout').setStripePaymentsForTests;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stitchspeak-checkout-secret-'));
process.env.DATA_DIR = dataDir;
process.env.STRIPE_SECRET_KEY = 'rk_test_placeholder';
delete process.env.STRIPE_WEBHOOK_SECRET;

let server: import('node:http').Server;
let base: string;
let cookie: string;

beforeAll(async () => {
  const [{ default: creditsRouter }, sessions, checkout] = await Promise.all([
    import('../src/routes/credits'),
    import('../src/services/sessionStore'),
    import('../src/services/stripeCheckout'),
  ]);
  setStripePaymentsForTests = checkout.setStripePaymentsForTests;
  const token = sessions.createSession({
    sub: 'buyer-1',
    email: 'buyer@example.com',
    identityProvider: 'email',
    emailVerified: true,
  });
  cookie = `ss_session=${token}`;

  const app = express();
  app.use(express.json());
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

afterAll(async () => {
  setStripePaymentsForTests(null);
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('checkout without a webhook secret', () => {
  it('refuses to create a checkout and does not call Stripe', async () => {
    let stripeCalls = 0;
    setStripePaymentsForTests({
      createCheckoutSession: async () => {
        stripeCalls += 1;
        throw new Error('Stripe should not be called');
      },
      listCheckoutSessions: async () => {
        throw new Error('Stripe should not be called');
      },
      retrievePaymentIntent: async () => {
        throw new Error('Stripe should not be called');
      },
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const response = await fetch(`${base}/api/credits/checkout`, {
        method: 'POST',
        headers: {
          Origin: 'http://localhost:5173',
          Cookie: cookie,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ packId: 'credits_7' }),
      });
      expect(response.status).toBe(503);
      expect(stripeCalls).toBe(0);
      expect(errorSpy.mock.calls.some((args) => String(args[0]).includes('STRIPE_WEBHOOK_SECRET'))).toBe(true);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
