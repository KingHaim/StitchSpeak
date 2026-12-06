import { isCreditAccountDeleted } from './creditStore.js';
import { orderPaymentCoversDiscountedTotal } from './paymentValidation.js';
import { getCreditPack } from './pricing.js';
import { stripePriceIdForPack } from './stripeCatalog.js';

export const STITCHSPEAK_APP = 'stitchspeak';

/** Normalized Checkout Session used for granting and for stored unapplied rows. */
export interface CheckoutSessionSnapshot {
  id: string;
  paymentStatus: string;
  sessionStatus: string;
  currency: string | null;
  amountSubtotal: number | null;
  amountTotal: number | null;
  amountDiscount: number | null;
  customerEmail: string | null;
  paymentIntentId: string | null;
  /** True when the session was created with Managed Payments (Stripe as merchant of record). */
  managedPayments: boolean;
  metadata: Record<string, string>;
}

export type CheckoutDecision =
  | { action: 'ignore'; reason: string }
  | {
      action: 'pending';
      reason: 'pending_or_unpaid';
      orderId: string;
      sub: string | null;
      packId: string | null;
      credits: number | null;
    }
  | {
      action: 'reject';
      reason: string;
      orderId: string;
      sub: string | null;
      packId: string | null;
      credits: number | null;
    }
  | {
      action: 'grant';
      orderId: string;
      sub: string;
      packId: string;
      credits: number;
      amountPaidCents: number;
      email?: string;
    };

export function checkoutOrderId(session: Pick<CheckoutSessionSnapshot, 'id' | 'paymentIntentId'>): string {
  return session.paymentIntentId || session.id;
}

function numberFromUnknown(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function stringMetadata(value: unknown): Record<string, string> | null {
  if (!value || typeof value !== 'object') return null;
  const metadata: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') metadata[key] = entry;
  }
  return metadata;
}

/** Rebuild a snapshot from an unapplied-order payload. Non-Stripe rows return null. */
export function snapshotFromStoredPayload(payload: unknown): CheckoutSessionSnapshot | null {
  if (!payload || typeof payload !== 'object') return null;
  const row = payload as Record<string, unknown>;
  const metadata = stringMetadata(row.metadata);
  if (!metadata || metadata.app !== STITCHSPEAK_APP) return null;
  return {
    id: typeof row.id === 'string' ? row.id : '',
    paymentStatus: typeof row.paymentStatus === 'string' ? row.paymentStatus : '',
    sessionStatus: typeof row.sessionStatus === 'string' ? row.sessionStatus : '',
    currency: typeof row.currency === 'string' ? row.currency : null,
    amountSubtotal: numberFromUnknown(row.amountSubtotal),
    amountTotal: numberFromUnknown(row.amountTotal),
    amountDiscount: numberFromUnknown(row.amountDiscount) ?? 0,
    customerEmail: typeof row.customerEmail === 'string' ? row.customerEmail : null,
    paymentIntentId: typeof row.paymentIntentId === 'string' ? row.paymentIntentId : null,
    managedPayments: row.managedPayments === true,
    metadata,
  };
}

/**
 * Decide whether a verified StitchSpeak Managed Payments session may grant credits.
 * The Stripe Price id is the pack lock. Tax-inclusive prices and Adaptive Pricing
 * (always on for Managed Payments) can change the charged currency and the split
 * between subtotal and total, so those amounts are checked only for internal
 * consistency. Promotion codes may lower the charged total.
 */
export function evaluateCheckoutSession(session: CheckoutSessionSnapshot): CheckoutDecision {
  if (session.metadata.app !== STITCHSPEAK_APP) {
    return { action: 'ignore', reason: 'not_stitchspeak' };
  }

  const orderId = checkoutOrderId(session);
  const sub = session.metadata.sub || '';
  const packId = session.metadata.packId || '';
  const pack = getCreditPack(packId);
  const creditsMeta = numberFromUnknown(session.metadata.credits);
  const context = {
    orderId,
    sub: sub || null,
    packId: packId || null,
    credits: pack?.credits ?? creditsMeta,
  };

  if (session.paymentStatus === 'unpaid') {
    return { action: 'pending', reason: 'pending_or_unpaid', ...context };
  }

  const reject = (reason: string): CheckoutDecision => ({ action: 'reject', reason, ...context });

  if (!orderId) return reject('missing_order_id');
  if (!sub) return reject('missing_sub');
  if (isCreditAccountDeleted(sub)) return reject('deleted_account');
  if (!pack || creditsMeta !== pack.credits) return reject('unknown_pack');
  if (!session.managedPayments) return reject('not_managed_payments');
  const expectedPrice = stripePriceIdForPack(pack.id);
  if (!expectedPrice || session.metadata.priceId !== expectedPrice) return reject('wrong_price');
  if (session.sessionStatus !== 'complete') return reject('unexpected_status');
  if (session.paymentStatus !== 'paid' && session.paymentStatus !== 'no_payment_required') {
    return reject('unexpected_status');
  }

  const payment = orderPaymentCoversDiscountedTotal({
    subtotal: session.amountSubtotal,
    total: session.amountTotal,
    discountTotal: session.amountDiscount,
  });
  if (!payment.ok || payment.amountPaidCents == null) return reject('underpaid');

  return {
    action: 'grant',
    orderId,
    sub,
    packId: pack.id,
    credits: pack.credits,
    amountPaidCents: payment.amountPaidCents,
    email: session.customerEmail || undefined,
  };
}

/**
 * Manual admin apply. A person has already reviewed the stored session, so a
 * failed automatic amount check can still be credited (recorded at 0 when the
 * provider total is inconsistent). This matches the previous reconcile action.
 */
export function adminGrantFromStripeSnapshot(session: CheckoutSessionSnapshot):
  | { ok: false; reason: string }
  | { ok: true; sub: string; credits: number; amountPaidCents: number; email?: string } {
  const sub = session.metadata.sub || '';
  const pack = getCreditPack(session.metadata.packId || '');
  if (!sub) return { ok: false, reason: 'missing_sub' };
  if (isCreditAccountDeleted(sub)) return { ok: false, reason: 'deleted_account' };
  if (!pack) return { ok: false, reason: 'unknown_pack' };
  const payment = orderPaymentCoversDiscountedTotal({
    subtotal: session.amountSubtotal,
    total: session.amountTotal,
    discountTotal: session.amountDiscount,
  });
  return {
    ok: true,
    sub,
    credits: pack.credits,
    amountPaidCents: payment.ok && payment.amountPaidCents != null ? payment.amountPaidCents : 0,
    email: session.customerEmail || undefined,
  };
}
