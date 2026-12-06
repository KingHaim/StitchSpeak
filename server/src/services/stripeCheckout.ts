import crypto from 'node:crypto';
import Stripe from 'stripe';
import type { CreditPack } from './pricing.js';
import { stripePriceIdForPack } from './stripeCatalog.js';
import {
  STITCHSPEAK_APP,
  type CheckoutSessionSnapshot,
} from './stripeFulfillment.js';

const STRIPE_API_VERSION: Stripe.LatestApiVersion = '2026-11-18.endive';

const LOCAL_ORIGINS = new Set([
  'http://localhost:5173',
  'http://localhost:4173',
]);

const PRODUCTION_ORIGINS = new Set([
  'https://stitch-speak.vercel.app',
  'https://stitchspeak.com',
  'https://www.stitchspeak.com',
  'https://kinghaim.github.io',
]);

const VERCEL_PREVIEW_REGEX = /^https:\/\/stitch-speak(-[a-z0-9-]+)?(-[a-z0-9-]+\.vercel\.app|\.vercel\.app)$/;

export interface StripeListedCheckout {
  id: string;
  status: string;
  userEmail: string | null;
  total: number | null;
  createdAt: string | null;
}

interface StripePayments {
  createCheckoutSession(
    params: Stripe.Checkout.SessionCreateParams,
    options?: Stripe.RequestOptions,
  ): Promise<Stripe.Checkout.Session>;
  listCheckoutSessions(
    params: Stripe.Checkout.SessionListParams,
  ): Promise<Stripe.ApiList<Stripe.Checkout.Session>>;
  retrievePaymentIntent(
    id: string,
    params?: Stripe.PaymentIntentRetrieveParams,
  ): Promise<Stripe.PaymentIntent>;
}

let paymentsOverride: StripePayments | null = null;

/** Test seam. Production uses the Stripe SDK. */
export function setStripePaymentsForTests(next: StripePayments | null): void {
  paymentsOverride = next;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} environment variable is not set.`);
  return value;
}

export function isStripeWebhookConfigured(): boolean {
  return Boolean(process.env.STRIPE_WEBHOOK_SECRET?.trim());
}

export function isStripeConfigured(): boolean {
  return Boolean(process.env.STRIPE_SECRET_KEY?.trim() && process.env.STRIPE_WEBHOOK_SECRET?.trim());
}

export function missingStripeConfig(): string[] {
  return ['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET'].filter((name) => !process.env[name]?.trim());
}

function stripeClient(): Stripe {
  return new Stripe(requiredEnv('STRIPE_SECRET_KEY'), { apiVersion: STRIPE_API_VERSION });
}

function payments(): StripePayments {
  if (paymentsOverride) return paymentsOverride;
  const client = stripeClient();
  return {
    createCheckoutSession: (params, options) => client.checkout.sessions.create(params, options),
    listCheckoutSessions: (params) => client.checkout.sessions.list(params),
    retrievePaymentIntent: (id, params) => client.paymentIntents.retrieve(id, params),
  };
}

function integrationIdentifier(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  const bytes = crypto.randomBytes(8);
  let suffix = '';
  for (let i = 0; i < 8; i += 1) suffix += alphabet[bytes[i]! % alphabet.length];
  return `stitchspeak_credits_${suffix}`;
}

export function checkoutReturnOrigin(requested: string): string {
  const fallback = (process.env.APP_URL || process.env.FRONTEND_URL?.split(',')[0] || 'https://stitchspeak.com')
    .trim()
    .replace(/\/$/, '');
  const normalized = requested.trim().replace(/\/$/, '');
  if (!normalized) return fallback;
  if (LOCAL_ORIGINS.has(normalized) || PRODUCTION_ORIGINS.has(normalized) || VERCEL_PREVIEW_REGEX.test(normalized)) {
    return normalized;
  }
  const extras = (process.env.FRONTEND_URL || '')
    .split(',')
    .map((value) => value.trim().replace(/\/$/, ''))
    .filter(Boolean);
  if (extras.includes(normalized)) return normalized;
  return fallback;
}

function assertHttpsHost(url: string, hostname: string, label: string): string {
  const parsed = new URL(url);
  const hostOk = parsed.hostname === hostname
    || (hostname === 'stripe.com' && parsed.hostname.endsWith('.stripe.com'));
  if (parsed.protocol !== 'https:' || !hostOk) {
    throw new Error(`Stripe returned an invalid ${label}.`);
  }
  return parsed.toString();
}

function customerEmail(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const email = value.trim();
  if (email.length > 200 || !/^[^\s@]+@[^\s@]+$/.test(email)) return undefined;
  return email;
}

export async function createStripeCheckout(params: {
  pack: CreditPack;
  userSub: string;
  userEmail?: string;
  origin: string;
}): Promise<string> {
  const price = stripePriceIdForPack(params.pack.id);
  if (!price) throw new Error(`No Stripe price is configured for pack ${params.pack.id}.`);

  const origin = checkoutReturnOrigin(params.origin);
  const metadata: Stripe.MetadataParam = {
    app: STITCHSPEAK_APP,
    packId: params.pack.id,
    credits: String(params.pack.credits),
    sub: params.userSub,
    priceId: price,
  };
  const email = customerEmail(params.userEmail);

  const session = await payments().createCheckoutSession({
    mode: 'payment',
    client_reference_id: params.userSub.slice(0, 200),
    ...(email ? { customer_email: email } : {}),
    line_items: [{ price, quantity: 1 }],
    success_url: `${origin}/?checkout=success`,
    cancel_url: `${origin}/?checkout=cancel`,
    allow_promotion_codes: true,
    metadata,
    payment_intent_data: { metadata },
    managed_payments: { enabled: true },
    integration_identifier: integrationIdentifier(),
  });

  if (!session.url) throw new Error('Stripe did not return a checkout URL.');
  return assertHttpsHost(session.url, 'checkout.stripe.com', 'checkout URL');
}

export function snapshotFromStripeSession(session: Stripe.Checkout.Session): CheckoutSessionSnapshot {
  const paymentIntent = session.payment_intent;
  const paymentIntentId = typeof paymentIntent === 'string'
    ? paymentIntent
    : paymentIntent?.id ?? null;
  const metadata: Record<string, string> = {};
  for (const [key, value] of Object.entries(session.metadata ?? {})) {
    if (typeof value === 'string') metadata[key] = value;
  }
  return {
    id: session.id,
    paymentStatus: session.payment_status ?? '',
    sessionStatus: session.status ?? '',
    currency: session.currency,
    amountSubtotal: session.amount_subtotal,
    amountTotal: session.amount_total,
    amountDiscount: session.total_details?.amount_discount ?? 0,
    customerEmail: session.customer_details?.email || session.customer_email || null,
    paymentIntentId,
    managedPayments: session.managed_payments?.enabled === true,
    metadata,
  };
}

export async function listStripeCheckoutsSince(since: Date): Promise<StripeListedCheckout[]> {
  const sinceSec = Math.floor(since.getTime() / 1000);
  const orders: StripeListedCheckout[] = [];
  let startingAfter: string | undefined;

  for (let page = 0; page < 10; page += 1) {
    const result = await payments().listCheckoutSessions({
      limit: 100,
      status: 'complete',
      created: { gte: sinceSec },
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });

    for (const session of result.data) {
      if (session.metadata?.app !== STITCHSPEAK_APP) continue;
      if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') continue;
      const snapshot = snapshotFromStripeSession(session);
      orders.push({
        id: snapshot.paymentIntentId || snapshot.id,
        status: 'paid',
        userEmail: snapshot.customerEmail,
        total: snapshot.amountTotal,
        createdAt: new Date(session.created * 1000).toISOString(),
      });
    }

    if (!result.has_more || result.data.length === 0) break;
    startingAfter = result.data[result.data.length - 1]?.id;
    if (!startingAfter) break;
  }

  return orders;
}

export async function getStripeReceiptUrl(orderId: string): Promise<string> {
  if (!orderId.startsWith('pi_')) {
    throw new Error('Stripe receipt is not available for this order.');
  }
  const intent = await payments().retrievePaymentIntent(orderId, { expand: ['latest_charge'] });
  const charge = intent.latest_charge;
  const receipt = charge && typeof charge !== 'string' ? charge.receipt_url : null;
  if (!receipt) throw new Error('Stripe did not return a receipt URL.');
  const parsed = new URL(receipt);
  const host = parsed.hostname;
  const allowed = parsed.protocol === 'https:' && (
    host === 'stripe.com' || host.endsWith('.stripe.com') ||
    host === 'link.com' || host.endsWith('.link.com')
  );
  if (!allowed) throw new Error('Stripe returned an invalid receipt URL.');
  return parsed.toString();
}

/**
 * Verify the Stripe-Signature header against the raw body. The SDK instance
 * is only a verifier here; this does not call the Stripe API.
 */
export function constructStripeEvent(rawBody: Buffer, signatureHeader: unknown): Stripe.Event {
  const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
  if (!secret || typeof signatureHeader !== 'string' || !signatureHeader) {
    throw new Error('Invalid signature.');
  }
  const key = process.env.STRIPE_SECRET_KEY?.trim() || 'sk_test_webhook_verify_only';
  const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
  return stripe.webhooks.constructEvent(rawBody, signatureHeader, secret);
}
